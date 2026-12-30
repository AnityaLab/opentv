import { lockedReferenceImages, workflowLevels } from '../../shared/canvas-inputs.ts';
import { canvasMediaInputs, getOrderedIncomingEntries, isWorkflowSource, NodeValidationError, normalizeImageMode, resolveCanvasVideoMode } from '../../shared/node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode, StoryEntity } from '../../shared/types.ts';
import { ImageLimitError } from '../providers/errors.ts';

const limitCodes = new Set(['video_ref_unsupported', 'video_ref_single_image', 'video_ref_slot_limit', 'video_frame_reference_conflict']);
const compatibleFrameError = 'Check video inputs. Supply one first frame or a separate set of reference images.';

function isImageLimit(error: unknown): error is Error {
  return error instanceof ImageLimitError || (error instanceof NodeValidationError && limitCodes.has(error.code ?? ''));
}

/**
 * Preflights a video node under continue-on-error so a missing, corrupt, or
 * rejected input cannot mask a permanent image limit while retaining the
 * specific media error for OpenDesign frame-limit conflicts.
 */
export class BranchPreflight {
  private mediaError?: NodeValidationError;

  /**
   * Reserves a synthetic slot for any unavailable direct image (explicit frame
   * ports, local `inputAssets`, legacy `in` edges, or `ref_image`) so frame
   * resolution and catalog limit checks still see every intended input slot.
   */
  reserveMissingImage<T extends { ref: AssetRef; targetHandle?: string; orderIdx: number }>(
    entry: T,
    planned: Array<T & { path: string }>,
  ) {
    planned.push({ ...entry, path: `__planned_missing_image__:${planned.length}` });
  }

  /**
   * Captures a `media_input_*` validation error so downstream model and catalog
   * limit checks can still determine whether the planned batch is unusable.
   */
  deferMediaError(error: unknown) {
    if (!(error instanceof NodeValidationError) || !error.code?.startsWith('media_input_')) throw error;
    this.mediaError = error;
  }

  async check(checkInputs: () => Promise<void>): Promise<Error | undefined> {
    try {
      await checkInputs();
    } catch (error) {
      if (!isImageLimit(error)) return undefined;
      // Preserve the specific media diagnostic when an OpenDesign / HappyWan
      // frame-limit conflict fires after a missing, corrupt, or rejected input.
      // Keep compatible-provider and reference-to-video limit errors intact (#1068).
      if (this.mediaError && error instanceof NodeValidationError &&
          error.code === 'video_frame_reference_conflict' && error.message !== compatibleFrameError) {
        return this.mediaError;
      }
      return error;
    }
    return undefined;
  }
}

function readsSheets(canvas: CanvasDocument, node: CanvasNode, scheduled: ReadonlySet<string>) {
  if (node.type === 'image') return normalizeImageMode(node.data.mode, node.data.model) !== 'upscale';
  if (node.type !== 'video') return false;
  const direct = canvasMediaInputs(node, getOrderedIncomingEntries(canvas, node.id), scheduled);
  const mode = resolveCanvasVideoMode(canvas, node, direct.imageEntries.length > 0);
  return mode === 'image-to-video' || mode === 'reference-to-video' || mode === 'video-to-video';
}

// Preserve the topological order, including the order between sheets that read
// one another. A reader before a sheet sees its saved version. A reader after
// it waits for the new version, but a failed sheet isn't a failed wire.
export function scheduleWorkflow(canvas: CanvasDocument, targetIds?: ReadonlySet<string>, entities?: readonly StoryEntity[]) {
  const nodes = canvas.nodes.filter(n => (!targetIds || targetIds.has(n.id)) && !isWorkflowSource(canvas, n));
  const levels = workflowLevels(canvas, nodes);
  if (!levels) throw new Error('Workflow graph contains a cycle; please remove circular edges');
  const scheduled = new Set(nodes.map(node => node.id));
  const sheets = new Set(lockedReferenceImages(canvas, entities).map(n => n.id).filter(id => scheduled.has(id)));
  const references = new Map<string, string[]>();
  if (!sheets.size) return { levels, references };
  const earlier = new Set<string>();
  const ordered = levels.flatMap(level => {
    const groups: CanvasNode[][] = [[]];
    let readers = false;
    for (const node of level) {
      const reads = readsSheets(canvas, node, scheduled);
      if (reads) {
        const refs = lockedReferenceImages(canvas, entities, node.id).filter(n => earlier.has(n.id));
        if (refs.length) references.set(node.id, refs.map(n => n.id));
      }
      if (sheets.has(node.id)) {
        earlier.add(node.id);
        if (readers) groups.push([]);
        groups.at(-1)!.push(node);
        groups.push([]);
        readers = false;
      } else if (reads) {
        groups.at(-1)!.push(node);
        readers = true;
      } else {
        groups[0].push(node);
      }
    }
    return groups.filter(group => group.length);
  });
  return { levels: ordered, references };
}

// Prior takes stay on disk. Hide failed outputs from input validation,
// provider requests and fingerprints for the duration of this read.
export function withoutFailedSheets(canvas: CanvasDocument, unavailable?: ReadonlySet<string>) {
  if (!unavailable?.size) return canvas;
  return { ...canvas, nodes: canvas.nodes.map(n => unavailable.has(n.id)
    ? { ...n, data: { ...n.data, outputAssets: undefined } } : n) };
}

/** Drops blocked videos and the work that only they would use. */
export function withoutBlockedBranches(levels: CanvasNode[][], { edges }: Pick<CanvasDocument, 'edges'>,
  blocked: ReadonlyMap<string, Error>, recovering: (node: CanvasNode) => unknown, references?: ReadonlyMap<string, string[]>) {
  const nodes = levels.flat();
  const scheduled = new Set(nodes.map(node => node.id));
  const consumed = new Set(edges.filter(edge => scheduled.has(edge.target)).map(edge => edge.source));
  // An order that is already paid for only needs collecting, not its inputs.
  const kept = new Set(nodes.filter(recovering).map(node => node.id));
  const pending = nodes.filter(node => !consumed.has(node.id)).map(node => node.id);
  while (pending.length) {
    const id = pending.pop()!;
    if (kept.has(id) || blocked.has(id) || !scheduled.has(id)) continue;
    kept.add(id);
    for (const source of references?.get(id) ?? []) pending.push(source);
    for (const edge of edges) if (edge.target === id) pending.push(edge.source);
  }
  return {
    levels: levels.map(level => level.filter(node => kept.has(node.id))).filter(level => level.length),
    unused: nodes.filter(node => !kept.has(node.id) && !blocked.has(node.id)),
  };
}

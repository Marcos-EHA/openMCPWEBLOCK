/**
 * Garbage Collector for SuperAssistant render_prescript resources.
 * 
 * Periodically sweeps completed function blocks that are no longer visible
 * in the viewport, cleaning up their observers, intervals, and cache entries
 * to prevent memory leaks in long conversations.
 */
import { createLogger } from '@extension/shared/lib/logger';
import {
  streamingObservers,
  streamingLastUpdated,
  updateQueue,
  completedStreams,
  abruptlyEndedStreams,
  resyncingBlocks,
} from './streamObserver';
import {
  stalledStreams,
  stalledStreamRetryCount,
  preExistingIncompleteBlocks,
} from './stalledStreamHandler';
import { renderedFunctionBlocks } from '../renderer/index';
import { partialParameterState, streamingContentLengths } from '../parser/parameterParser';
import { renderedFunctionResults } from '../renderer/functionResult';

const logger = createLogger('ResourceGC');

// GC configuration
const GC_INTERVAL_MS = 30_000; // Run GC every 30 seconds
const COMPLETED_GRACE_PERIOD_MS = 10_000; // Keep completed blocks for 10s after completion
const VIEWPORT_MARGIN_PX = 500; // Consider blocks within 500px of viewport as "visible"
const MAX_RETAINED_BLOCKS = 20; // Always keep at most this many completed blocks in memory

// Track when blocks were completed for grace period
const blockCompletionTimestamps = new Map<string, number>();

let gcTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Check if an element is within or near the viewport
 */
const isNearViewport = (element: Element): boolean => {
  const rect = element.getBoundingClientRect();
  const viewportHeight = window.innerHeight;
  const viewportWidth = window.innerWidth;
  
  return (
    rect.bottom > -VIEWPORT_MARGIN_PX &&
    rect.top < viewportHeight + VIEWPORT_MARGIN_PX &&
    rect.right > -VIEWPORT_MARGIN_PX &&
    rect.left < viewportWidth + VIEWPORT_MARGIN_PX
  );
};

/**
 * Clean up all tracking state for a single block ID
 */
const cleanupBlock = (blockId: string): void => {
  // Disconnect and remove MutationObserver
  const observer = streamingObservers.get(blockId);
  if (observer) {
    observer.disconnect();
    streamingObservers.delete(blockId);
  }

  // Clean Maps/Sets
  streamingLastUpdated.delete(blockId);
  updateQueue.delete(blockId);
  completedStreams.delete(blockId);
  abruptlyEndedStreams.delete(blockId);
  resyncingBlocks.delete(blockId);
  stalledStreams.delete(blockId);
  stalledStreamRetryCount.delete(blockId);
  preExistingIncompleteBlocks.delete(blockId);
  partialParameterState.delete(blockId);
  blockCompletionTimestamps.delete(blockId);
  
  // Clean streamingContentLengths entries for this block
  for (const key of streamingContentLengths.keys()) {
    if (key.startsWith(blockId)) {
      streamingContentLengths.delete(key);
    }
  }
  
  // Remove DOM reference (this is the big one for memory)
  renderedFunctionBlocks.delete(blockId);
};

/**
 * Run a GC sweep
 */
export const runGCSweep = (): void => {
  const now = Date.now();
  let cleaned = 0;
  let retained = 0;
  const toClean: string[] = [];
  
  // Phase 1: Track newly completed blocks
  for (const [blockId] of completedStreams) {
    if (!blockCompletionTimestamps.has(blockId)) {
      blockCompletionTimestamps.set(blockId, now);
    }
  }
  
  // Phase 2: Identify blocks eligible for cleanup
  for (const [blockId, element] of renderedFunctionBlocks) {
    // Skip blocks that are still loading/streaming
    if (element.classList.contains('function-loading')) {
      retained++;
      continue;
    }
    
    // Skip blocks still in the DOM and near viewport
    if (document.body.contains(element) && isNearViewport(element)) {
      retained++;
      continue;
    }
    
    // Skip recently completed blocks (grace period)
    const completedAt = blockCompletionTimestamps.get(blockId);
    if (completedAt && (now - completedAt) < COMPLETED_GRACE_PERIOD_MS) {
      retained++;
      continue;
    }
    
    // This block is eligible for cleanup
    toClean.push(blockId);
  }
  
  // Phase 3: Also clean orphaned entries in tracking Maps that have no 
  // corresponding rendered block (leaked state)
  const knownBlockIds = new Set(renderedFunctionBlocks.keys());
  
  for (const blockId of streamingObservers.keys()) {
    if (!knownBlockIds.has(blockId) && !toClean.includes(blockId)) {
      toClean.push(blockId);
    }
  }
  
  for (const blockId of completedStreams.keys()) {
    if (!knownBlockIds.has(blockId) && !toClean.includes(blockId)) {
      toClean.push(blockId);
    }
  }
  
  // Phase 4: If we still have too many retained blocks, clean oldest first
  if (retained > MAX_RETAINED_BLOCKS) {
    const retainedBlocks = [...renderedFunctionBlocks.entries()]
      .filter(([id]) => !toClean.includes(id))
      .map(([id, el]) => ({
        id,
        completed: blockCompletionTimestamps.get(id) || 0,
        inDOM: document.body.contains(el),
        nearViewport: document.body.contains(el) && isNearViewport(el),
      }))
      .filter(b => !b.nearViewport) // Never clean blocks near viewport
      .sort((a, b) => a.completed - b.completed); // Oldest first
    
    const excessCount = retained - MAX_RETAINED_BLOCKS;
    for (let i = 0; i < Math.min(excessCount, retainedBlocks.length); i++) {
      toClean.push(retainedBlocks[i].id);
    }
  }
  
  // Phase 5: Execute cleanup
  for (const blockId of toClean) {
    cleanupBlock(blockId);
    cleaned++;
  }
  
  // Phase 6: Clean renderedFunctionResults for blocks no longer in DOM
  for (const [resultId, element] of renderedFunctionResults) {
    if (!document.body.contains(element)) {
      renderedFunctionResults.delete(resultId);
      cleaned++;
    }
  }
  
  if (cleaned > 0) {
    logger.debug(
      `GC sweep: cleaned ${cleaned} blocks/results, ` +
      `retained ${renderedFunctionBlocks.size}, ` +
      `observers: ${streamingObservers.size}, ` +
      `completed: ${completedStreams.size}`
    );
  }
};

/**
 * Start the periodic GC sweep
 */
export const startResourceGC = (): void => {
  if (gcTimer) {
    clearInterval(gcTimer);
  }
  
  gcTimer = setInterval(runGCSweep, GC_INTERVAL_MS);
  logger.debug('Resource GC started (interval: ' + GC_INTERVAL_MS + 'ms)');
};

/**
 * Stop the periodic GC sweep
 */
export const stopResourceGC = (): void => {
  if (gcTimer) {
    clearInterval(gcTimer);
    gcTimer = null;
    logger.debug('Resource GC stopped');
  }
};

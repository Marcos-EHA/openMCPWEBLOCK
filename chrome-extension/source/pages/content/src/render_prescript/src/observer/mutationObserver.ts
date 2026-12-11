import { CONFIG } from '../core/config';
import { startFreshCallTracking, stopFreshCallTracking } from '../renderer/freshAutoExecution';
import { debounce } from '../utils/index';
import { renderFunctionCall, renderedFunctionBlocks, processedElements } from '../renderer/index';
import { stabilizeBlock, unstabilizeBlock } from '../renderer/components';
import {
  monitorNode,
  streamingObservers,
  updateQueue,
  streamingLastUpdated,
  completedStreams,
  startProgressiveUpdates,
  getActiveStreamIntervalCount,
} from './streamObserver';
import type { StabilizedBlock } from '../core/types';
import { containsFunctionCalls, streamingContentLengths } from '../parser/index';
import { isQuotedProtocolBlock } from '../parser/protocolGuard';
import {
  preExistingIncompleteBlocks,
  startStalledStreamDetection,
  stopStalledStreamDetection,
} from './stalledStreamHandler';
import { createLogger } from '@extension/shared/lib/logger';
import { recordExecutionDiagnostic } from '@extension/shared/lib/execution-diagnostics';

// State for processing and observers
let isProcessing = false;
let functionCallObserver: MutationObserver | null = null;
let updateThrottleTimer: ReturnType<typeof setTimeout> | null = null;

const logger = createLogger('MutationObserver');

// Elements whose processing already failed once; reported a single time so a broken node cannot flood the console.
const reportedFailures = new WeakSet<Element>();

// Cache elements permanently inside owned/user/result containers so we do not re-run .closest() on every DOM mutation.
const ignoredTargetElements = new WeakSet<HTMLElement>();
// Cache completed .function-block cards so we do not re-run .querySelector('.execute-button') on every pass.
const completedFunctionBlockCards = new WeakSet<Element>();
// Track last inspected text length of non-function <pre>/<code> elements so static code blocks are not re-parsed on every mutation.
const nonFunctionElementLengths = new WeakMap<HTMLElement, number>();
// Cache historical non-function <pre>/<code> elements so we do not even read .textContent unless they mutate.
const inspectedStaticElements = new WeakSet<HTMLElement>();
// Track target elements dirtied by recent DOM mutations so streaming passes inspect O(1) elements instead of all <pre> blocks.
const dirtyTargetElements = new Set<HTMLElement>();
let historicalDrainTimer: number | null = null;
let historicalPendingElements: HTMLElement[] = [];
const INTERNAL_UI_SELECTOR =
  '.function-block, .function-result, #mcp-sidebar-shadow-host, #mcp-popover-container, .stalled-indicator, textarea, input, form, [contenteditable="true"], .ProseMirror';

// Extend window type
declare global {
  interface Window {
    _isProcessing?: boolean;
    _updateQueue?: Map<string, HTMLElement>;
    _stalledStreams?: Set<string>;
    _stalledStreamRetryCount?: Map<string, number>;
    _processUpdateQueue?: () => void;
    preExistingIncompleteBlocks?: Set<string>;
  }
}

/**
 * Process queued updates with stabilization for smoothness
 */
export const processUpdateQueue = (): void => {
  const validUpdates = new Map<string, HTMLElement>();
  updateQueue.forEach((node, blockId) => {
    if (document.body.contains(node)) {
      validUpdates.set(blockId, node);
      // Update the last updated timestamp
      streamingLastUpdated.set(blockId, Date.now());
      // If previously marked as stalled, remove that marker
      if (window._stalledStreams && window._stalledStreams.has(blockId)) {
        window._stalledStreams.delete(blockId);
        const stalledIndicator = document.querySelector(`.stalled-indicator[data-stalled-for="${blockId}"]`);
        if (stalledIndicator) stalledIndicator.remove();
      }
    } else {
      if (CONFIG.debug) logger.debug(`Node for block ${blockId} removed, skipping update and cleaning up.`);
      const observer = streamingObservers.get(blockId);
      if (observer) {
        observer.disconnect();
        streamingObservers.delete(blockId);
      }
      renderedFunctionBlocks.delete(blockId); setTimeout(() => { const hasConnectedSource = Array.from(document.querySelectorAll('[data-block-id="' + blockId + '"]')).some(el => !el.classList.contains('function-block') && document.body.contains(el)); if (!hasConnectedSource) { document.querySelectorAll('.function-block.function-loading[data-block-id="' + blockId + '"]').forEach(orphan => orphan.remove()); } }, 150);
      streamingLastUpdated.delete(blockId);
      if (window._stalledStreams) window._stalledStreams.delete(blockId);
      // Clean up keys starting with blockId- from streamingContentLengths
      Array.from(streamingContentLengths.keys())
        .filter(key => key.startsWith(`${blockId}-`))
        .forEach(key => streamingContentLengths.delete(key));
    }
  });

  if (validUpdates.size === 0) {
    updateQueue.clear();
    if (isProcessing) {
      isProcessing = false;
      window._isProcessing = false;
    }
    return;
  }

  updateQueue.clear();
  validUpdates.forEach((node, blockId) => updateQueue.set(blockId, node));

  if (isProcessing) return;
  isProcessing = true;
  window._isProcessing = true;

  const stabilizedBlocks = new Map<string, StabilizedBlock>();

  try {
    // if (CONFIG.usePositionFixed) {
    //     updateQueue.forEach((node, blockId) => {
    //         const stabilized = stabilizeBlock(blockId);
    //         if (stabilized) {
    //             stabilizedBlocks.set(blockId, stabilized);
    //         }
    //     });
    // }

    const queuedUpdates = Array.from(updateQueue.entries());
    updateQueue.clear();

    queuedUpdates.forEach(([blockId, node]) => {
      if (CONFIG.debug) logger.debug(`Processing update for block: ${blockId}`);
      try {
        renderFunctionCall(node as HTMLPreElement, { current: isProcessing });
      } catch (e) {
        logger.error(`Error processing update for block ${blockId}:`, e);
      }
    });

    const hasLargeStreaming = Array.from(streamingContentLengths.values()).some(
      length => length > CONFIG.largeContentThreshold,
    );

    if (hasLargeStreaming) {
      startProgressiveUpdates();
    }
  } catch (e) {
    logger.error('Error processing update queue:', e);
  } finally {
    // if (stabilizedBlocks.size > 0) {
    //     setTimeout(() => {
    //         stabilizedBlocks.forEach((stabilized) => {
    //             unstabilizeBlock(stabilized);
    //         });
    //     }, CONFIG.stabilizeTimeout);
    // }
    isProcessing = false;
    window._isProcessing = false;
  }
};

// Expose shared state to window
if (typeof window !== 'undefined') {
  window._isProcessing = isProcessing;
  window._updateQueue = updateQueue;
  window._stalledStreams = window._stalledStreams || new Set<string>();
  window._stalledStreamRetryCount = window._stalledStreamRetryCount || new Map<string, number>();
  window.preExistingIncompleteBlocks = preExistingIncompleteBlocks;
  window._processUpdateQueue = processUpdateQueue;
}

/**
 * Process all function calls in the document
 */
export const processFunctionCalls = (): number => {
  const processedCount = checkForUnprocessedFunctionCalls();
  return processedCount;
};

/**
 * Check for unprocessed function calls in the document
 */
const OWNED_ANCESTOR = '.function-block, pre[data-block-id], code[data-block-id]';
const USER_OR_RESULT_CONTAINER =
  '[data-message-author-role="user"], [data-testid="user-message"], [data-test-id="user-query"], user-query, [data-author="user"], [data-turn-role="User"], [aria-label="Your message"], [data-role="user"], .function-result';
const INITIAL_SYNC_PROCESS_LIMIT = 40;
const HISTORICAL_DRAIN_BATCH_SIZE = 24;

const collectDirtyTargetElement = (el: HTMLElement): void => {
  if (ignoredTargetElements.has(el)) return;
  if (el.tagName.toLowerCase() === 'code' && el.closest('pre')) {
    ignoredTargetElements.add(el);
    return;
  }
  inspectedStaticElements.delete(el);
  dirtyTargetElements.add(el);
};

const processSingleTargetElement = (element: HTMLElement): boolean => {
  try {
    if (element.isConnected === false || ignoredTargetElements.has(element)) return false;

    const previousSibling = element.previousElementSibling;
    const hasPreviousFunctionBlock = previousSibling?.classList.contains('function-block') ?? false;
    const isKnownCompletedCard =
      hasPreviousFunctionBlock && previousSibling ? completedFunctionBlockCards.has(previousSibling) : false;
    const previousBlockIncomplete =
      hasPreviousFunctionBlock &&
      !isKnownCompletedCard &&
      (previousSibling?.classList.contains('function-loading') || !previousSibling?.querySelector('.execute-button'));
    if (hasPreviousFunctionBlock && !previousBlockIncomplete && previousSibling && !isKnownCompletedCard) {
      completedFunctionBlockCards.add(previousSibling);
    }
    if (processedElements.has(element) && !previousBlockIncomplete) return false;
    if (hasPreviousFunctionBlock && !previousBlockIncomplete) return false;
    if (!previousBlockIncomplete && inspectedStaticElements.has(element) && !dirtyTargetElements.has(element)) {
      return false;
    }

    if (element.tagName.toLowerCase() === 'code' && element.closest('pre')) {
      ignoredTargetElements.add(element);
      return false;
    }
    if (element.parentElement?.closest(OWNED_ANCESTOR)) {
      if (element.closest('.function-block')) ignoredTargetElements.add(element);
      return false;
    }
    if (element.closest('.function-block') || element.closest(USER_OR_RESULT_CONTAINER)) {
      ignoredTargetElements.add(element);
      return false;
    }

    const rawText = element.textContent || '';
    const currentTextLength = rawText.length;
    if (!previousBlockIncomplete && nonFunctionElementLengths.get(element) === currentTextLength) {
      inspectedStaticElements.add(element);
      return false;
    }

    // Result wrappers and historical replays are not calls. Checked structurally, so a live call that only
    // MENTIONS <function_result> in a parameter value is still rendered.
    if (isQuotedProtocolBlock(rawText) || !containsFunctionCalls(element).hasFunctionCalls) {
      nonFunctionElementLengths.set(element, currentTextLength);
      inspectedStaticElements.add(element);
      return false;
    }

    const hadOwnBlockId = element.hasAttribute('data-block-id');
    let existingBlockId = hasPreviousFunctionBlock ? previousSibling?.getAttribute('data-block-id') : null;
    if (!existingBlockId && element.parentElement) {
      const orphanLoading = element.parentElement.querySelector('.function-block.function-loading[data-block-id]');
      const orphanId = orphanLoading?.getAttribute('data-block-id');
      if (orphanId && !document.querySelector('pre[data-block-id="' + orphanId + '"], code[data-block-id="' + orphanId + '"]')) {
        existingBlockId = orphanId;
      }
    }
    const blockId = existingBlockId || element.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    // renderFunctionCall reads the id from the element, so it must be set before the call.
    element.setAttribute('data-block-id', blockId);
    let result = false;
    try {
      result = renderFunctionCall(element as HTMLPreElement, { current: false });
    } catch (renderError) {
      if (!hadOwnBlockId && !existingBlockId && !processedElements.has(element)) {
        element.removeAttribute('data-block-id');
      }
      throw renderError;
    }
    if (result) {
      nonFunctionElementLengths.delete(element);
      inspectedStaticElements.delete(element);
      const resolvedBlockId = element.getAttribute('data-block-id') || blockId;
      const renderedCard =
        renderedFunctionBlocks.get(resolvedBlockId) ||
        (element.previousElementSibling?.classList.contains('function-block')
          ? (element.previousElementSibling as HTMLDivElement)
          : null);
      const isAlreadyComplete =
        !!renderedCard &&
        renderedCard.classList.contains('function-complete') &&
        !renderedCard.classList.contains('function-loading') &&
        !!renderedCard.querySelector('.execute-button');
      if (isAlreadyComplete) {
        if (renderedCard) completedFunctionBlockCards.add(renderedCard);
        completedStreams.set(resolvedBlockId, true);
      } else {
        monitorNode(element, resolvedBlockId);
      }
      return true;
    } else if (!hadOwnBlockId && !existingBlockId && !processedElements.has(element)) {
      // Not a call (yet): do not leave a freshly invented id behind on an unrelated <pre>/<code>.
      element.removeAttribute('data-block-id');
      nonFunctionElementLengths.set(element, currentTextLength);
      inspectedStaticElements.add(element);
    }
  } catch (error) {
    if (!reportedFailures.has(element)) {
      reportedFailures.add(element);
      logger.error('Skipping a block that failed to process:', error);
    }
  }
  return false;
};

const drainHistoricalPendingElements = (): void => {
  historicalDrainTimer = null;
  if (historicalPendingElements.length === 0) return;
  const batch = historicalPendingElements.splice(
    Math.max(0, historicalPendingElements.length - HISTORICAL_DRAIN_BATCH_SIZE),
    HISTORICAL_DRAIN_BATCH_SIZE,
  );
  for (const el of batch) {
    processSingleTargetElement(el);
  }
  if (historicalPendingElements.length > 0) {
    historicalDrainTimer = window.setTimeout(drainHistoricalPendingElements, 16);
  }
};

export const checkForUnprocessedFunctionCalls = (): number => {
  let processedCount = 0;

  if (dirtyTargetElements.size > 0) {
    const candidates = Array.from(dirtyTargetElements);
    dirtyTargetElements.clear();
    for (const candidate of candidates) {
      inspectedStaticElements.delete(candidate);
      if (processSingleTargetElement(candidate)) {
        processedCount++;
      }
    }
    return processedCount;
  }

  const uninspectedElements: HTMLElement[] = [];
  for (const selector of CONFIG.targetSelectors) {
    const found = document.querySelectorAll<HTMLElement>(selector);
    for (let i = 0; i < found.length; i++) {
      const el = found[i];
      if (ignoredTargetElements.has(el)) continue;
      if (el.tagName.toLowerCase() === 'code' && el.closest('pre')) {
        ignoredTargetElements.add(el);
        continue;
      }
      const prev = el.previousElementSibling;
      const hasCard = prev?.classList.contains('function-block') ?? false;
      const isKnownComplete = hasCard && prev ? completedFunctionBlockCards.has(prev) : false;
      const cardIncomplete =
        hasCard &&
        !isKnownComplete &&
        (prev?.classList.contains('function-loading') || !prev?.querySelector('.execute-button'));
      if (hasCard && !cardIncomplete && prev && !isKnownComplete) {
        completedFunctionBlockCards.add(prev);
      }
      if (!cardIncomplete && (processedElements.has(el) || hasCard || inspectedStaticElements.has(el))) {
        continue;
      }
      uninspectedElements.push(el);
    }
  }

  if (uninspectedElements.length > INITIAL_SYNC_PROCESS_LIMIT) {
    const immediateSlice = uninspectedElements.slice(-INITIAL_SYNC_PROCESS_LIMIT);
    historicalPendingElements = uninspectedElements.slice(0, -INITIAL_SYNC_PROCESS_LIMIT);
    if (historicalDrainTimer === null && historicalPendingElements.length > 0) {
      historicalDrainTimer = window.setTimeout(drainHistoricalPendingElements, 16);
    }
    for (const element of immediateSlice) {
      if (processSingleTargetElement(element)) {
        processedCount++;
      }
    }
    return processedCount;
  }

  for (const element of uninspectedElements) {
    if (processSingleTargetElement(element)) {
      processedCount++;
    }
  }

  return processedCount;
};

/**
 * Start direct monitoring of content for function calls
 */
export const startDirectMonitoring = (): void => {
  if (!CONFIG.enableDirectMonitoring) return;

  // Start with a clean slate
  stopDirectMonitoring();

  // Historical calls may be rendered, but only a fresh submission can permit auto-execution.
  startFreshCallTracking();
  processFunctionCalls();

  // Set up stalled stream detection
  startStalledStreamDetection();

  // Define a function to observe DOM changes and process new function calls
  const handleDomChanges = debounce(() => {
    if (isProcessing) return;
    try {
      const processedCount = checkForUnprocessedFunctionCalls();
      if (processedCount > 0 && CONFIG.debug) {
        logger.debug(`Processed ${processedCount} new function blocks`);
      }
    } catch (error) {
      // Never let a failed pass escape into the page's error stream (chrome://extensions lists it).
      logger.error('DOM pass failed:', error);
    }
  }, CONFIG.updateThrottle);

  const targetSelectorCombined = CONFIG.targetSelectors.join(',');
  const streamingSelectorCombined = CONFIG.streamingContainerSelectors.join(',');

  // Track mutation batches for performance monitoring
  let mutationBatchCount = 0;

  // Create a mutation observer to watch for changes to the DOM
  functionCallObserver = new MutationObserver(mutations => {
    mutationBatchCount++;
    if (isProcessing) return;
    let shouldProcess = false;
    let potentialFunctionCall = false;

    for (const mutation of mutations) {
      const targetParent =
        mutation.target.nodeType === Node.ELEMENT_NODE
          ? (mutation.target as Element)
          : mutation.target.parentElement;
      if (targetParent?.closest(INTERNAL_UI_SELECTOR)) {
        continue;
      }

      // Check if any added nodes might contain function calls
      if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            const element = node as Element;
            if (element.matches(INTERNAL_UI_SELECTOR) || element.closest(INTERNAL_UI_SELECTOR)) {
              continue;
            }

            // Check for target elements or containers
            const isTargetElement = CONFIG.targetSelectors.some(selector => element.matches(selector));
            if (isTargetElement) {
              collectDirtyTargetElement(element as HTMLElement);
              shouldProcess = true;
              continue;
            }

            // Only querySelector on small subtrees to avoid O(n) scans
            if (targetSelectorCombined && element.childElementCount < 50) {
              const foundTargets = element.querySelectorAll<HTMLElement>(targetSelectorCombined);
              if (foundTargets.length > 0) {
                for (let i = 0; i < foundTargets.length; i++) {
                  collectDirtyTargetElement(foundTargets[i]);
                }
                shouldProcess = true;
                continue;
              }
            }

            // Check for streaming container elements
            const isStreamingContainer = CONFIG.streamingContainerSelectors.some(selector => element.matches(selector));
            const hasStreamingContainers =
              !isStreamingContainer && streamingSelectorCombined && element.childElementCount < 50
                ? element.querySelector(streamingSelectorCombined) !== null
                : false;
            if (isStreamingContainer || hasStreamingContainers) {
              shouldProcess = true;
              break;
            }

            // Light check: only scan textContent for small elements to avoid
            // expensive layout-triggering reads on large DOM subtrees
            const textContent = element.childNodes.length <= 3 ? element.textContent : null;
            if (textContent && textContent.length < 5000) {
              const hasXMLPattern =
                textContent.includes('<function_calls>') ||
                textContent.includes('<invoke');

              const hasJSONPattern =
                textContent.includes('"type"') &&
                (textContent.includes('function_call') || textContent.includes('parameter'));

              if (hasXMLPattern || hasJSONPattern) {
                potentialFunctionCall = true;
                shouldProcess = true;
                break;
              }
            }
          } else if (node.nodeType === Node.TEXT_NODE) {
            // Also check text nodes for function call patterns (XML or JSON)
            const textContent = node.textContent || '';

            const hasXMLPattern =
              textContent.includes('<function_calls>') ||
              textContent.includes('<invoke');

            // Be lenient for JSON - allow partial/streaming content
            const looksLikeJSONStart = textContent.length < 50 && textContent.trim().startsWith('{');
            const hasJSONPattern =
              (textContent.includes('"type"') &&
                (textContent.includes('function_call') || textContent.includes('parameter'))) ||
              looksLikeJSONStart;

            if (hasXMLPattern || hasJSONPattern) {
              const ancestorTarget = targetSelectorCombined
                ? node.parentElement?.closest<HTMLElement>(targetSelectorCombined)
                : null;
              if (ancestorTarget) collectDirtyTargetElement(ancestorTarget);
              potentialFunctionCall = true;
              shouldProcess = true;
            }
          }
        }
      } else if (mutation.type === 'characterData') {
        // Check if the characterData mutation might be adding function call content (XML or JSON)
        const textContent = mutation.target.textContent || '';

        const hasXMLPattern =
          textContent.includes('<function_calls>') ||
          textContent.includes('<invoke');

        // Be lenient for JSON detection - allow partial/streaming content
        // Check if it looks like JSON start, not just complete patterns
        const trimmed = textContent.length < 50 ? textContent.trim() : '';
        const looksLikeJSONStart = trimmed.startsWith('{') || trimmed.startsWith('[');
        const hasJSONPattern =
          (textContent.includes('"type"') &&
            (textContent.includes('function_call') || textContent.includes('parameter'))) ||
          looksLikeJSONStart;

        if (hasXMLPattern || hasJSONPattern) {
          const ancestorTarget = targetSelectorCombined
            ? mutation.target.parentElement?.closest<HTMLElement>(targetSelectorCombined)
            : null;
          if (ancestorTarget) collectDirtyTargetElement(ancestorTarget);
          potentialFunctionCall = true;
          shouldProcess = true;
        }
      }
    }

    if (shouldProcess) {
      if (potentialFunctionCall && CONFIG.debug) {
        logger.debug('Potential function call detected, processing DOM changes');
      }
      handleDomChanges();
    }
  });

  // Configure the observer to watch for changes to the document
  functionCallObserver.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true, // Also watch for text content changes
  });
  recordExecutionDiagnostic('OBSERVER_MONITORING_STARTED', {
    monitoringEnabled: true,
    targetSelectors: CONFIG.targetSelectors,
    streamingContainerSelectors: CONFIG.streamingContainerSelectors,
  });

  if (CONFIG.debug) logger.debug('Direct monitoring started for function calls');
};

/**
 * Stop direct monitoring of content for function calls
 */
export const stopDirectMonitoring = (): void => {
  stopFreshCallTracking();
  recordExecutionDiagnostic('STREAM_MONITORING_STOPPED', {
    activeStreamIntervals: getActiveStreamIntervalCount(),
    removalReason: 'stream_intervals_not_owned_by_observer_cleanup',
  });

  // Disconnect the main mutation observer
  if (functionCallObserver) {
    functionCallObserver.disconnect();
    functionCallObserver = null;
  }

  // Disconnect all streaming observers
  streamingObservers.forEach(observer => observer.disconnect());
  streamingObservers.clear();

  // Clear the streaming update timer
  if (updateThrottleTimer) {
    clearTimeout(updateThrottleTimer);
    updateThrottleTimer = null;
  }

  if (historicalDrainTimer !== null) {
    clearTimeout(historicalDrainTimer);
    historicalDrainTimer = null;
  }
  historicalPendingElements = [];
  dirtyTargetElements.clear();

  // Stop stalled stream detection
  stopStalledStreamDetection();

  if (CONFIG.debug) logger.debug('Direct monitoring stopped for function calls');
};

/**
 * Initialize the observer for function calls
 */
export const initializeObserver = (): void => {
  if (CONFIG.enableDirectMonitoring) {
    startDirectMonitoring();
  }
};

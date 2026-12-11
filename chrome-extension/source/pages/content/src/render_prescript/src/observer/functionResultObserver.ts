import { CONFIG } from '../core/config';
import { renderFunctionResult, processedResultElements } from '../renderer/functionResult';
import { createLogger } from '@extension/shared/lib/logger';

// State for processing and observers

const logger = createLogger('FunctionResultObserver');

const isProcessing = false;
let functionResultObserver: MutationObserver | null = null;
let resultDebounceTimer: ReturnType<typeof setTimeout> | null = null;
const ignoredResultElements = new WeakSet<HTMLElement>();
const nonResultElementLengths = new WeakMap<HTMLElement, number>();
const inspectedStaticResultElements = new WeakSet<HTMLElement>();
const dirtyResultElements = new Set<HTMLElement>();
let historicalResultDrainTimer: ReturnType<typeof setTimeout> | null = null;
let historicalResultPendingElements: HTMLElement[] = [];
const RESULT_INITIAL_SYNC_LIMIT = 40;
const RESULT_HISTORICAL_DRAIN_BATCH = 24;
const RESULT_INTERNAL_IGNORE_SELECTOR =
  '.function-block, .function-result, #mcp-sidebar-shadow-host, #mcp-popover-container, .stalled-indicator, textarea, input, form, [contenteditable="true"], .ProseMirror, [role="textbox"]';

const collectDirtyResultElement = (el: HTMLElement): void => {
  if (ignoredResultElements.has(el) || processedResultElements.has(el)) return;
  inspectedStaticResultElements.delete(el);
  dirtyResultElements.add(el);
};

const processSingleResultElement = (element: HTMLElement): boolean => {
  if (element.isConnected === false || processedResultElements.has(element) || ignoredResultElements.has(element)) {
    return false;
  }
  if (inspectedStaticResultElements.has(element) && !dirtyResultElements.has(element)) {
    return false;
  }
  if (element.closest('.function-block, .function-result, #mcp-sidebar-shadow-host, #mcp-popover-container')) {
    ignoredResultElements.add(element);
    return false;
  }
  const text = element.textContent || '';
  const currentLength = text.length;
  if (nonResultElementLengths.get(element) === currentLength) {
    inspectedStaticResultElements.add(element);
    return false;
  }
  if (!text.includes('<function_result') && !text.includes('</function_result>') && !text.includes('<system_message')) {
    nonResultElementLengths.set(element, currentLength);
    inspectedStaticResultElements.add(element);
    return false;
  }
  const isProcessingRef = { current: isProcessing };
  const success = renderFunctionResult(element, isProcessingRef);
  if (success) {
    nonResultElementLengths.delete(element);
    inspectedStaticResultElements.delete(element);
    return true;
  } else if (!processedResultElements.has(element)) {
    nonResultElementLengths.set(element, currentLength);
    inspectedStaticResultElements.add(element);
  }
  return false;
};

const drainHistoricalResultElements = (): void => {
  historicalResultDrainTimer = null;
  if (historicalResultPendingElements.length === 0) return;
  const batch = historicalResultPendingElements.splice(
    Math.max(0, historicalResultPendingElements.length - RESULT_HISTORICAL_DRAIN_BATCH),
    RESULT_HISTORICAL_DRAIN_BATCH,
  );
  for (const el of batch) {
    processSingleResultElement(el);
  }
  if (historicalResultPendingElements.length > 0) {
    historicalResultDrainTimer = setTimeout(drainHistoricalResultElements, 16);
  }
};

/**
 * Process all function results in the document
 * @returns Number of processed function results
 */
export const processFunctionResults = (): number => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    return 0;
  }

  return checkForUnprocessedFunctionResults();
};

/**
 * Check for unprocessed function results in the document
 * @returns Number of processed function results
 */
export const checkForUnprocessedFunctionResults = (): number => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    return 0;
  }

  let processedCount = 0;

  if (dirtyResultElements.size > 0) {
    const candidates = Array.from(dirtyResultElements);
    dirtyResultElements.clear();
    for (const candidate of candidates) {
      inspectedStaticResultElements.delete(candidate);
      if (processSingleResultElement(candidate)) {
        processedCount++;
      }
    }
    if (CONFIG.debug && processedCount > 0) {
      logger.debug(`Processed ${processedCount} function results`);
    }
    return processedCount;
  }

  const targetElements = getTargetElements().filter(
    el => !processedResultElements.has(el) && !ignoredResultElements.has(el) && !inspectedStaticResultElements.has(el),
  );

  if (targetElements.length > RESULT_INITIAL_SYNC_LIMIT) {
    const immediateSlice = targetElements.slice(-RESULT_INITIAL_SYNC_LIMIT);
    historicalResultPendingElements = targetElements.slice(0, -RESULT_INITIAL_SYNC_LIMIT);
    if (historicalResultDrainTimer === null && historicalResultPendingElements.length > 0) {
      historicalResultDrainTimer = setTimeout(drainHistoricalResultElements, 16);
    }
    for (const element of immediateSlice) {
      if (processSingleResultElement(element)) {
        processedCount++;
      }
    }
    return processedCount;
  }

  for (const element of targetElements) {
    if (processSingleResultElement(element)) {
      processedCount++;
    }
  }

  if (CONFIG.debug && processedCount > 0) {
    logger.debug(`Processed ${processedCount} function results`);
  }

  return processedCount;
};

/**
 * Get all elements in the document that might contain function results
 * @returns Array of HTML elements
 */
const getTargetElements = (): HTMLElement[] => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    return [];
  }

  const elements: HTMLElement[] = [];

  // Get all elements matching the function result selectors
  for (const selector of CONFIG.function_result_selector) {
    try {
      // Handle standard CSS selector
      const matches = document.querySelectorAll(selector);
      for (const match of Array.from(matches)) {
        if (match instanceof HTMLElement) {
          elements.push(match);
        }
      }
    } catch (e) {
      logger.error(`Invalid selector: ${selector}`, e);
      // Try alternative approach for complex selectors with unescaped characters
      if (selector.includes('.') && selector.includes(' ')) {
        handleComplexSelector(selector, elements);
      } else if (selector.startsWith('div.') && selector.split('.').length > 2) {
        handleMultiClassSelector(selector, elements);
      } else if (selector.includes('.')) {
        handleFallbackSelector(selector, elements);
      }
    }
  }

  return elements;
};

/**
 * Handle a complex selector with multiple parts
 * @param selector The complex CSS selector
 * @param elements Array to add found elements to
 */
const handleComplexSelector = (selector: string, elements: HTMLElement[]): void => {
  // Split by spaces to get individual parts
  const parts = selector.split(' ');

  // Start with all elements matching the first part
  let currentMatches: Element[] = Array.from(document.querySelectorAll(parts[0]));

  // For each subsequent part, filter the matches
  for (let i = 1; i < parts.length; i++) {
    const nextPart = parts[i];
    const nextMatches: Element[] = [];

    for (const match of currentMatches) {
      // Find children matching the next part
      const children = match.querySelectorAll(nextPart);
      children.forEach(child => nextMatches.push(child));
    }

    currentMatches = nextMatches;
  }

  // Add the final matches to the elements array
  for (const match of currentMatches) {
    if (match instanceof HTMLElement && !elements.includes(match)) {
      elements.push(match);
    }
  }
};

/**
 * Handle a selector with multiple classes on a single element
 * @param selector The multi-class selector (e.g., 'div.class1.class2.class3')
 * @param elements Array to add found elements to
 */
const handleMultiClassSelector = (selector: string, elements: HTMLElement[]): void => {
  // Parse the selector to get element type and classes
  const [elementType, ...classNames] = selector.split('.');

  // Find all elements of the specified type
  const allElements = document.querySelectorAll(elementType);

  // Filter elements that have all the specified classes
  for (const element of Array.from(allElements)) {
    if (classNames.every(className => element.classList.contains(className))) {
      if (element instanceof HTMLElement && !elements.includes(element)) {
        elements.push(element);
      }
    }
  }
};

/**
 * Fallback method for handling selectors that might be causing errors
 * @param selector The problematic selector
 * @param elements Array to add found elements to
 */
const handleFallbackSelector = (selector: string, elements: HTMLElement[]): void => {
  if (CONFIG.debug) {
    logger.debug(`Using fallback method for selector: ${selector}`);
  }

  // Try to extract the element type and classes
  const match = selector.match(/^([a-z]+)\.(.*)/i);
  if (!match) return;

  const [, elementType, classesStr] = match;
  const classes = classesStr.split('.');

  // Find all elements of the specified type
  const allElements = document.querySelectorAll(elementType);

  // Check each element for the required classes
  for (const element of Array.from(allElements)) {
    // For complex selectors, we'll be more lenient and match if ANY of the classes match
    const hasAnyClass = classes.some(cls => element.classList.contains(cls));

    if (hasAnyClass && element instanceof HTMLElement && !elements.includes(element)) {
      elements.push(element);
    }
  }
};

/**
 * Handle DOM changes by checking for new function results
 */
const handleDomChanges = (): void => {
  if (resultDebounceTimer !== null) {
    clearTimeout(resultDebounceTimer);
  }
  resultDebounceTimer = setTimeout(() => {
    resultDebounceTimer = null;
    processFunctionResults();
  }, 120);
};

/**
 * Start direct monitoring of content for function results
 */
export const startFunctionResultMonitoring = (): void => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    if (CONFIG.debug) {
      logger.debug('Function result monitoring disabled: no selectors configured');
    }
    return;
  }

  if (functionResultObserver) {
    stopFunctionResultMonitoring();
  }

  if (CONFIG.debug) {
    logger.debug('Starting function result monitoring');
  }

  // Initial processing
  processFunctionResults();

  const resultSelectorCombined = CONFIG.function_result_selector.join(',');

  // Create a new mutation observer
  functionResultObserver = new MutationObserver(mutations => {
    let shouldProcess = false;
    let potentialFunctionResult = false;

    // Check if any mutation might contain a function result
    for (const mutation of mutations) {
      const targetEl =
        mutation.target.nodeType === Node.ELEMENT_NODE
          ? (mutation.target as Element)
          : mutation.target.parentElement;
      if (targetEl?.closest(RESULT_INTERNAL_IGNORE_SELECTOR)) {
        continue;
      }

      if (mutation.type === 'childList') {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            const element = node as Element;
            if (element.matches(RESULT_INTERNAL_IGNORE_SELECTOR) || element.closest(RESULT_INTERNAL_IGNORE_SELECTOR)) {
              continue;
            }

            // Fast check for function result markers only when target selector matches
            let isOrHasTarget = false;
            try {
              if (element.matches(resultSelectorCombined)) {
                isOrHasTarget = true;
                collectDirtyResultElement(element as HTMLElement);
              } else if (element.childElementCount < 80) {
                const foundResults = element.querySelectorAll<HTMLElement>(resultSelectorCombined);
                if (foundResults.length > 0) {
                  isOrHasTarget = true;
                  for (let i = 0; i < foundResults.length; i++) {
                    collectDirtyResultElement(foundResults[i]);
                  }
                }
              }
            } catch (_e) {
              isOrHasTarget = CONFIG.function_result_selector!.some(selector => {
                try {
                  if (element.matches(selector)) {
                    collectDirtyResultElement(element as HTMLElement);
                    return true;
                  }
                  if (element.childElementCount < 80) {
                    const found = element.querySelectorAll<HTMLElement>(selector);
                    for (let i = 0; i < found.length; i++) {
                      collectDirtyResultElement(found[i]);
                    }
                    return found.length > 0;
                  }
                  return false;
                } catch (_err) {
                  return false;
                }
              });
            }

            if (!isOrHasTarget && element.childElementCount > 8) {
              continue;
            }

            const textContent = element.textContent || '';
            if (
              textContent.includes('<function_result') ||
              textContent.includes('</function_result>') ||
              textContent.includes('<system_message')
            ) {
              potentialFunctionResult = true;
              shouldProcess = true;
              continue;
            }

            if (isOrHasTarget && (textContent.length === 0 || textContent.includes('<function_result'))) {
              shouldProcess = true;
              continue;
            }
          } else if (node.nodeType === Node.TEXT_NODE) {
            // Also check text nodes for function result patterns
            const textContent = node.textContent || '';
            if (textContent.includes('<function_result') || textContent.includes('</function_result>')) {
              try {
                const ancestorResult = node.parentElement?.closest<HTMLElement>(resultSelectorCombined);
                if (ancestorResult) collectDirtyResultElement(ancestorResult);
              } catch (_e) {
                // Ignore invalid combined selector
              }
              potentialFunctionResult = true;
              shouldProcess = true;
            }
          }
        }
      } else if (mutation.type === 'characterData') {
        // Check if the characterData mutation might be adding function result content
        const textContent = mutation.target.textContent || '';
        if (textContent.includes('<function_result') || textContent.includes('</function_result>')) {
          try {
            const ancestorResult = mutation.target.parentElement?.closest<HTMLElement>(resultSelectorCombined);
            if (ancestorResult) collectDirtyResultElement(ancestorResult);
          } catch (_e) {
            // Ignore invalid combined selector
          }
          potentialFunctionResult = true;
          shouldProcess = true;
        }
      }
    }

    if (shouldProcess) {
      if (potentialFunctionResult && CONFIG.debug) {
        logger.debug('Potential function result detected, processing DOM changes');
      }
      handleDomChanges();
    }
  });

  // Configure the observer to watch for changes to the document
  functionResultObserver.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  if (CONFIG.debug) {
    logger.debug('Function result monitoring started');
  }
};

/**
 * Stop direct monitoring of content for function results
 */
export const stopFunctionResultMonitoring = (): void => {
  if (resultDebounceTimer !== null) {
    clearTimeout(resultDebounceTimer);
    resultDebounceTimer = null;
  }
  if (historicalResultDrainTimer !== null) {
    clearTimeout(historicalResultDrainTimer);
    historicalResultDrainTimer = null;
  }
  historicalResultPendingElements = [];
  dirtyResultElements.clear();
  if (functionResultObserver) {
    functionResultObserver.disconnect();
    functionResultObserver = null;

    if (CONFIG.debug) {
      logger.debug('Function result monitoring stopped');
    }
  }
};

/**
 * Initialize the observer for function results
 */
export const initializeFunctionResultObserver = (): void => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    if (CONFIG.debug) {
      logger.debug('Function result observer not initialized: no selectors configured');
    }
    return;
  }

  startFunctionResultMonitoring();
};

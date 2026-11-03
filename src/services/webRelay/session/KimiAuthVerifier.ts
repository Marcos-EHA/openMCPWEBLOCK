import {
  getPageWsUrl,
  isAllowedDomainForPlatform,
  sendCdpCommand,
  type SessionCookieParam,
} from './SessionBroker.js'

export type KimiAuthStatus = 'authenticated' | 'loginRequired' | 'unverified'

export interface KimiAuthResult {
  status: KimiAuthStatus
  hasValidSession: boolean
  cookieCount: number
  reason: string
}

interface KimiDomInspection {
  isKimiPage: boolean
  hasLoginElements: boolean
  hasComposer: boolean
}

export function hasActiveKimiAuthCookie(cookies: SessionCookieParam[]): boolean {
  const now = Date.now()
  return cookies.some(cookie =>
    isAllowedDomainForPlatform(cookie.domain, 'kimi') &&
    /(?:session|auth|token)/i.test(cookie.name) &&
    !/csrf/i.test(cookie.name) &&
    Boolean(cookie.value) &&
    (!cookie.expires || cookie.expires <= 0 || cookie.expires * 1000 > now),
  )
}

export function classifyKimiAuth(
  hasAuthCookie: boolean,
  dom: KimiDomInspection,
  cookieCount = 0,
): KimiAuthResult {
  if (!dom.isKimiPage) {
    return {
      status: 'unverified',
      hasValidSession: false,
      cookieCount,
      reason: 'The active Master tab is not the Kimi chat page.',
    }
  }

  if (dom.hasLoginElements) {
    return {
      status: 'loginRequired',
      hasValidSession: false,
      cookieCount,
      reason: 'Kimi sign-in controls are visible in the active tab.',
    }
  }

  if (hasAuthCookie && dom.hasComposer) {
    return {
      status: 'authenticated',
      hasValidSession: true,
      cookieCount,
      reason: 'An active Kimi auth cookie and chat composer are available.',
    }
  }

  return {
    status: 'unverified',
    hasValidSession: false,
    cookieCount,
    reason: hasAuthCookie
      ? 'A Kimi auth cookie exists, but the chat composer is not available yet.'
      : 'OpenMCP could not verify an active Kimi auth cookie; sign-in state is unknown.',
  }
}

export async function verifyKimiAuth(debugPort: number): Promise<KimiAuthResult> {
  const wsUrl = await getPageWsUrl(debugPort, 'kimi.ai')
  await sendCdpCommand(wsUrl, 'Network.enable')
  const cookieResult = await sendCdpCommand<{ cookies: SessionCookieParam[] }>(
    wsUrl,
    'Network.getCookies',
    { urls: ['https://www.kimi.ai'] },
  )
  const cookies = (cookieResult?.cookies ?? [])
    .filter(cookie => isAllowedDomainForPlatform(cookie.domain, 'kimi'))

  const expression = `(() => {
    const visible = element => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return bounds.width > 0 && bounds.height > 0 &&
        style.display !== 'none' && style.visibility !== 'hidden';
    };
    const hasLoginElements = [...document.querySelectorAll('button, a')].some(element => {
      const text = (element.textContent || '').trim().toLowerCase();
      return visible(element) &&
        ['log in', 'login', 'sign in', 'iniciar sesión', 'iniciar sesion'].includes(text);
    });
    const hasComposer = [...document.querySelectorAll(
      '.chat-input-editor[contenteditable="true"][data-lexical-editor="true"]'
    )].some(element => visible(element));
    return {
      isKimiPage: location.hostname === 'www.kimi.ai' || location.hostname === 'kimi.ai',
      hasLoginElements,
      hasComposer
    };
  })()`
  const domResult = await sendCdpCommand<{ result?: { value?: KimiDomInspection } }>(
    wsUrl,
    'Runtime.evaluate',
    { expression, returnByValue: true },
  )
  if (!domResult?.result?.value) {
    throw new Error('Runtime.evaluate returned no Kimi DOM inspection result.')
  }

  return classifyKimiAuth(
    hasActiveKimiAuthCookie(cookies),
    domResult.result.value,
    cookies.length,
  )
}

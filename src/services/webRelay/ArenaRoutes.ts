export function isArenaDirectChatPath(pathname: string): boolean {
  const normalizedPath = pathname.replace(/\/+$/, '') || '/'
  return normalizedPath === '/text/direct' || /^\/c\/[^/]+$/.test(normalizedPath)
}

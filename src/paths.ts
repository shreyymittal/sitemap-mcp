// Path helpers shared by the crawler (which stores paths) and the search (which looks them up).

// The path a page is stored under: the URL's own path, percent-decoded, without query or hash. The trailing slash is
// kept, because the chat links visitors to this exact path and some servers need it.
export function pagePath(url: string, base = 'http://x'): string {
  const { pathname } = new URL(url, base);
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

// The form used to compare paths: decoded, no query or hash, no trailing slash except "/".
export function canonicalPath(url: string, base = 'http://x'): string {
  const path = pagePath(url, base);
  return path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
}

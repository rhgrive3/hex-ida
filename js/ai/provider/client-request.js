// @ts-check
function isLoopbackHostname(hostname) {
  const value = String(hostname || '').trim().toLowerCase();
  return value === 'localhost' || value === '127.0.0.1' || value === '[::1]' || value === '::1';
}

export function isAllowedProtocol(url) {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHostname(url.hostname));
}

// Recheck after registration so an abort during setup cannot be lost.
export function trackProviderRequest(controllers, controller, options) {
  const onAbort = () => controller.abort(options.signal?.reason ?? 'cancelled');
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();
  }
  controllers.add(controller);
  return () => {
    controllers.delete(controller);
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  };
}

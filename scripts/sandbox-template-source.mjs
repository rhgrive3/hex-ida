// Function#toString inside the srcdoc/Blob templates must see the reviewed
// source, not esbuild's renamed identifiers or whitespace. Serialize only the
// three marked function declarations with LF line endings, as committed.
export function pinSandboxTemplateSources(source) {
  // Keep the emitted CSP-pinned text identical on CRLF checkouts.
  source = source.replace(/\r\n/g, '\n');
  const names = ['binaryTransportBytes', 'createBinaryTransportNatives', 'workerProgram'];
  for (const name of names) {
    const start = '\nfunction ' + name + '(';
    const closingBrace = '\n}';
    const end = closingBrace + '\n/* @end-sandbox-source ' + name + ' */\n';
    const first = source.indexOf(start), last = source.indexOf(end);
    if (first < 0 || last <= first || first !== source.lastIndexOf(start) ||
        last !== source.lastIndexOf(end)) {
      throw new Error('Invalid sandbox source boundaries: ' + name);
    }
    const slot = '${' + name + '.toString()}';
    if (!source.includes(slot)) throw new Error('Missing sandbox source slot: ' + name);
    const raw = source.slice(first + 1, last + closingBrace.length);
    source = source.split(slot).join('${' + JSON.stringify(raw) + '}');
  }
  return source;
}

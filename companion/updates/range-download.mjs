// The official release CDN supports HTTP ranges. A stalled transfer only loses
// the bytes not yet read in its part; service.mjs still hashes the entire file.
const partSize = 1024 * 1024;
const width = 4;
const attempts = 4;

export async function rangeDownload(url, size, signal, headers, open) {
  async function part(start, end, allowWhole = false) {
    const chunks = [];
    let offset = start, failures = 0;
    while (offset <= end) {
      signal.throwIfAborted();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      let response;
      try {
        response = await open(url, deadline, { ...headers, 'Accept-Encoding': 'identity', Range: `bytes=${offset}-${end}` });
        if (allowWhole && offset === 0 && response.statusCode === 200) {
          // A CDN that ignores ranges can still be read using the whole-file deadline.
          response.destroy();
          return null;
        }
        if (response.statusCode !== 206 || response.headers['content-range'] !== `bytes ${offset}-${end}/${size}` ||
            (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
          const error = new Error('Invalid release asset range');
          error.permanent = response.statusCode < 500 && response.statusCode !== 429;
          throw error;
        }
        for await (const chunk of response) {
          if (chunk.length > end + 1 - offset) {
            throw Object.assign(new Error('Release range exceeds requested size'), { permanent: true });
          }
          offset += chunk.length;
          chunks.push(chunk);
        }
        if (offset !== end + 1) throw new Error('Incomplete release asset range');
      } catch (e) {
        // Only retain received bytes from a response whose range was validated.
        if (e.permanent || ++failures >= attempts) throw e;
        signal.throwIfAborted();
      } finally { response?.destroy(); }
    }
    return Buffer.concat(chunks, end + 1 - start);
  }
  const firstLength = Math.min(partSize, size);
  const first = await part(0, firstLength - 1, true);
  if (first === null) {
    const response = await open(url, signal, headers);
    if (response.statusCode === 200) return response;
    response.destroy();
    throw new Error('Release asset download unavailable');
  }
  // Bound memory to four parts and release them in offset order. On failure,
  // let every request in the batch close before the caller retries.
  return (async function* () {
    yield first;
    for (let start = firstLength; start < size; start += partSize * width) {
      const ranges = [];
      for (let i = 0; i < width && start + i * partSize < size; i++) {
        const at = start + i * partSize;
        ranges.push(part(at, Math.min(size, at + partSize) - 1));
      }
      const ready = await Promise.allSettled(ranges);
      const error = ready.find(r => r.status === 'rejected');
      if (error) throw error.reason;
      for (const r of ready) yield r.value;
    }
  })();
}

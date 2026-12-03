import { net } from "electron";
import { Readable } from "node:stream";

export function requestWorkspaceUpdate(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = init.signal;
    signal?.throwIfAborted();
    const request = net.request({
      url,
      headers: Object.fromEntries(new Headers(init.headers)),
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
    });
    let incoming: Readable | undefined;
    const abort = () => {
      incoming?.destroy(signal?.reason);
      request.abort();
      reject(signal?.reason);
    };
    const cleanup = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    // net.fetch cannot return manual redirects; ClientRequest exposes them here.
    // Never call followRedirect: a validated CDN target gets a new request, without auth.
    request.once("redirect", (status, _method, location) => {
      cleanup();
      request.abort();
      resolve(new Response(null, { status, headers: { location } }));
    });
    request.once("response", (response) => {
      // Electron uses a Node Readable here, but its public declaration is EventEmitter.
      const read = response as unknown as Readable;
      incoming = read;
      read.once("error", reject);
      read.once("close", () => {
        cleanup();
        if (!read.readableEnded) request.abort();
      });
      try {
        const status = response.statusCode;
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value === "string") headers.set(name, value);
          else if (value) for (const entry of value) headers.append(name, entry);
        }
        const body = status === 204 || status === 205 || status === 304
          ? null : Readable.toWeb(read) as unknown as ReadableStream<Uint8Array>;
        if (!body) read.resume();
        resolve(new Response(body, { status, headers }));
      } catch (error) {
        request.abort();
        reject(error);
      }
    });
    request.once("error", (error) => {
      cleanup();
      reject(error);
    });
    request.end();
  });
}

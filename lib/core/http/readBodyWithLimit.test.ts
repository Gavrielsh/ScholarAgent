import {
  PayloadTooLargeError,
  readRequestBodyWithLimit,
  requestFromLimitedBody,
} from "@/lib/core/http/readBodyWithLimit";

function post(body: string, headers?: Record<string, string>): Request {
  return new Request("http://localhost/test", {
    method: "POST",
    headers: { "content-type": "text/plain", ...headers },
    body,
  });
}

describe("readRequestBodyWithLimit", () => {
  it("rejects a Content-Length over the cap without reading", async () => {
    // No body: the Fetch constructor would otherwise overwrite Content-Length
    // to match the payload, defeating the header-only fast path this covers.
    const request = new Request("http://localhost/test", {
      method: "POST",
      headers: { "content-length": "1000" },
    });
    await expect(readRequestBodyWithLimit(request, 10)).rejects.toBeInstanceOf(
      PayloadTooLargeError
    );
  });

  it("returns the body when it is within the cap", async () => {
    const bytes = await readRequestBodyWithLimit(post("hello"), 16);
    expect(new TextDecoder().decode(bytes)).toBe("hello");
  });

  it("accepts a body whose size equals the cap", async () => {
    const bytes = await readRequestBodyWithLimit(post("abcd"), 4);
    expect(bytes.byteLength).toBe(4);
  });

  it("aborts while streaming once the cap is exceeded", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("abcdefghij"));
        controller.close();
      },
    });
    const request = new Request("http://localhost/test", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    await expect(readRequestBodyWithLimit(request, 4)).rejects.toBeInstanceOf(
      PayloadTooLargeError
    );
  });

  it("rebuilds a Request that can still be parsed", async () => {
    const original = post("field=1", {
      "content-type": "application/x-www-form-urlencoded",
    });
    const bytes = await readRequestBodyWithLimit(original, 64);
    const replayed = requestFromLimitedBody(original, bytes);
    const form = await replayed.formData();
    expect(form.get("field")).toBe("1");
  });
});

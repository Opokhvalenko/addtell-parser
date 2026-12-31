const BOUNDARY = "----adtell-test-boundary";

export type MultipartFile = { name: string; type: string; bytes: Buffer };

/** A multipart/form-data body as a browser sends the "Create ad" form, with an optional file. */
export function multipart(fields: Record<string, string>, file?: MultipartFile) {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="creative"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      ),
      file.bytes,
      Buffer.from("\r\n"),
    );
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { "content-type": `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

/** A valid 1×1 PNG. */
export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** A PNG of exactly `size` bytes: the 1×1 image followed by padding (decoders stop at IEND). */
export function pngOfSize(size: number): Buffer {
  if (size < PNG_1X1.length) throw new Error(`pngOfSize: at least ${PNG_1X1.length} bytes`);
  return Buffer.concat([PNG_1X1, Buffer.alloc(size - PNG_1X1.length)]);
}

/** A PNG whose header says `width` × `height`; the pixels stay those of the 1×1 image. */
export function pngOfSides(width: number, height: number): Buffer {
  const png = Buffer.from(PNG_1X1);
  // The signature (8 bytes), the length and name of IHDR (8), then the two sides
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

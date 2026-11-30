import { describe, expect, it } from "vitest";

import { FailureError } from "../../src/core/failure";
import { Scope } from "../../src/core/scope";
import {
  cropOne,
  encodeSurface,
  fillBackdropIfJpeg,
} from "../../src/image/encode";
import type {
  PixelBackend,
  RgbaFrame,
  Surface,
} from "../../src/platform/pixels";
import {
  createMemoryPixelBackend,
  createRgbaFrameBlob,
} from "../../src/platform/pixels";

const BYTES_PER_PIXEL = 4;
const WHITE = [255, 255, 255, 255] as const;

const transparentFrame = (): RgbaFrame => ({
  width: 2,
  height: 2,
  data: new Uint8ClampedArray([
    255, 0, 0, 0, 0, 0, 255, 128, 0, 255, 0, 255, 255, 255, 0, 255,
  ]),
});

const pixelAt = (
  surface: Surface,
  x: number,
  y: number
): [number, number, number, number] => {
  const row = surface.readRows(y, 1);
  return [
    row[x * BYTES_PER_PIXEL] ?? 0,
    row[x * BYTES_PER_PIXEL + 1] ?? 0,
    row[x * BYTES_PER_PIXEL + 2] ?? 0,
    row[x * BYTES_PER_PIXEL + 3] ?? 0,
  ];
};

const stubSurface = (
  encode: () => Promise<Blob>,
  width = 3,
  height = 2
): Surface => ({
  width,
  height,
  draw: () => {
    throw new Error("stub surface cannot draw");
  },
  fill: () => {
    // The stub encodes a fixed blob; filling is a no-op.
  },
  readRows: () => new Uint8ClampedArray(0),
  encode,
  release: () => {
    // The stub owns no canvas.
  },
});

const captureFailure = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
};

describe("encode", () => {
  it("[I2] paints #ffffff under a transparent pixel before a JPEG draw", async () => {
    const backend = createMemoryPixelBackend();
    const frame = await backend.decode(createRgbaFrameBlob(transparentFrame()));
    const surface = backend.createSurface(2, 2);

    fillBackdropIfJpeg(surface, "image/jpeg");
    surface.draw(
      frame,
      { sx: 0, sy: 0, sw: 2, sh: 2 },
      { dx: 0, dy: 0, dw: 2, dh: 2 }
    );

    expect(pixelAt(surface, 0, 0)).toStrictEqual(WHITE);
    expect(pixelAt(surface, 1, 1)).toStrictEqual([255, 255, 0, 255]);

    frame.close();
    surface.release();
  });

  it("[I2] leaves transparent pixels untouched for PNG", async () => {
    const backend = createMemoryPixelBackend();
    const frame = await backend.decode(createRgbaFrameBlob(transparentFrame()));
    const surface = backend.createSurface(2, 2);

    fillBackdropIfJpeg(surface, "image/png");
    surface.draw(
      frame,
      { sx: 0, sy: 0, sw: 2, sh: 2 },
      { dx: 0, dy: 0, dw: 2, dh: 2 }
    );

    expect(pixelAt(surface, 0, 0)).toStrictEqual([0, 0, 0, 0]);

    frame.close();
    surface.release();
  });

  it("[I20] relabels a WebP request that the encoder returns as PNG", async () => {
    const backend = createMemoryPixelBackend({
      supportedEncoders: ["image/png", "image/jpeg"],
    });
    const surface = backend.createSurface(2, 1);
    surface.fill("#336699");

    const part = await encodeSurface(surface, { mime: "image/webp" });

    expect({
      mime: part.mime,
      blobType: part.blob.type,
      width: part.width,
      height: part.height,
    }).toStrictEqual({
      mime: "image/png",
      blobType: "image/png",
      width: 2,
      height: 1,
    });

    surface.release();
  });

  it("[I20] treats an encoded blob with an empty type as PNG", async () => {
    const surface = stubSurface(() =>
      Promise.resolve(new Blob([new Uint8Array([1])]))
    );

    const part = await encodeSurface(surface, { mime: "image/webp" });

    expect({ mime: part.mime, blobType: part.blob.type }).toStrictEqual({
      mime: "image/png",
      blobType: "",
    });
  });

  it("[I20] fails when the encoder returns an unsupported type", async () => {
    const surface = stubSurface(() =>
      Promise.resolve(new Blob([new Uint8Array([1])], { type: "image/avif" }))
    );

    await expect(
      encodeSurface(surface, { mime: "image/jpeg" })
    ).rejects.toMatchObject({
      failure: {
        kind: "encode-mismatch",
        expected: "image/jpeg",
        actual: "image/avif",
      },
    });
  });

  it("[I20] cropOne reports the encoder's actual MIME after a fallback", async () => {
    const backend = createMemoryPixelBackend({
      supportedEncoders: ["image/png"],
    });
    const scope = new Scope();

    const output = await cropOne(
      createRgbaFrameBlob(transparentFrame()),
      { sx: 1, sy: 0, sw: 1, sh: 2 },
      { mime: "image/webp" },
      backend,
      scope
    );

    expect({
      mime: output.mime,
      relabeledFrom: output.relabeledFrom,
      notice: output.fallbackNotice !== undefined,
      parts: output.parts.length,
    }).toStrictEqual({
      mime: "image/png",
      relabeledFrom: "image/webp",
      notice: true,
      parts: 1,
    });

    await scope.close();
  });

  it("[I20] cropOne returns one part at the exact crop size", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();

    const output = await cropOne(
      createRgbaFrameBlob(transparentFrame()),
      { sx: 1, sy: 0, sw: 1, sh: 2 },
      { mime: "image/png" },
      backend,
      scope
    );

    expect(output.parts.at(0)).toMatchObject({
      mime: "image/png",
      width: 1,
      height: 2,
    });
    expect({ width: output.width, height: output.height }).toStrictEqual({
      width: 1,
      height: 2,
    });

    await scope.close();
  });

  it("closes the decoded bitmap and output surface after a successful crop", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();

    await cropOne(
      createRgbaFrameBlob(transparentFrame()),
      { sx: 0, sy: 0, sw: 2, sh: 2 },
      { mime: "image/png" },
      backend,
      scope
    );

    expect(backend.stats).toMatchObject({
      openBitmaps: 1,
      closedBitmaps: 1,
      activeBitmaps: 0,
      activeSurfaces: 0,
    });

    await scope.close();
  });

  it("closes the decoded bitmap and output surface when drawing throws", async () => {
    const inner = createMemoryPixelBackend();
    const backend: PixelBackend = {
      decode: inner.decode,
      createSurface: (width, height) => {
        const surface = inner.createSurface(width, height);
        return {
          get width(): number {
            return surface.width;
          },
          get height(): number {
            return surface.height;
          },
          draw: () => {
            throw new Error("draw failed");
          },
          fill: surface.fill,
          readRows: surface.readRows,
          encode: surface.encode,
          release: surface.release,
        };
      },
    };
    const scope = new Scope();

    const failure = await captureFailure(
      cropOne(
        createRgbaFrameBlob(transparentFrame()),
        { sx: 0, sy: 0, sw: 2, sh: 2 },
        { mime: "image/jpeg" },
        backend,
        scope
      )
    );

    expect(failure).toMatchObject({ message: "draw failed" });
    expect(inner.stats).toMatchObject({
      closedBitmaps: 1,
      activeBitmaps: 0,
      activeSurfaces: 0,
    });

    await scope.close();
  });

  it("rejects a crop outside the decoded frame", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();

    await expect(
      cropOne(
        createRgbaFrameBlob(transparentFrame()),
        { sx: 1, sy: 0, sw: 2, sh: 2 },
        { mime: "image/png" },
        backend,
        scope
      )
    ).rejects.toThrow(/exceeds/u);
    expect(backend.stats).toMatchObject({
      activeBitmaps: 0,
      activeSurfaces: 0,
    });

    await scope.close();
  });
});

describe("failure typing", () => {
  it("surfaces an encode mismatch as a FailureError", async () => {
    const surface = stubSurface(() =>
      Promise.resolve(new Blob([new Uint8Array([1])], { type: "image/bmp" }))
    );

    const failure = await captureFailure(
      encodeSurface(surface, { mime: "image/png" })
    );

    expect(failure).toBeInstanceOf(FailureError);
    expect(failure).toMatchObject({
      failure: { kind: "encode-mismatch" },
    });
  });
});

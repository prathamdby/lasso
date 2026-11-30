import { describe, expect, it } from "vitest";

import type {
  MemoryPixelStats,
  RgbaFrame,
  Surface,
} from "../../src/platform/pixels";
import {
  createMemoryPixelBackend,
  createRgbaFrameBlob,
} from "../../src/platform/pixels";

const RED = [255, 0, 0, 255] as const;
const GREEN = [0, 255, 0, 255] as const;
const BLUE = [0, 0, 255, 255] as const;
const YELLOW = [255, 255, 0, 255] as const;
const BLACK = [0, 0, 0, 255] as const;

const patternRaster = (): RgbaFrame => ({
  width: 2,
  height: 2,
  data: new Uint8ClampedArray([...RED, ...GREEN, ...BLUE, ...YELLOW]),
});

const pixelAt = (
  surface: Surface,
  x: number,
  y: number
): [number, number, number, number] => {
  const row = surface.readRows(y, 1);
  return [
    row[x * 4] ?? 0,
    row[x * 4 + 1] ?? 0,
    row[x * 4 + 2] ?? 0,
    row[x * 4 + 3] ?? 0,
  ];
};

describe("memory pixel backend", () => {
  describe("surface pixels", () => {
    it("fills every pixel with an opaque hex color", () => {
      const surface = createMemoryPixelBackend().createSurface(2, 2);
      surface.fill("#ff0000");

      expect(surface.width).toBe(2);
      expect(surface.height).toBe(2);
      expect(pixelAt(surface, 0, 0)).toStrictEqual(RED);
      expect(pixelAt(surface, 1, 1)).toStrictEqual(RED);

      surface.release();
    });

    it("accepts shorthand hex and rgba colors", () => {
      const backend = createMemoryPixelBackend();
      const opaque = backend.createSurface(1, 1);
      const translucent = backend.createSurface(1, 1);

      opaque.fill("#0f0");
      translucent.fill("rgba(0, 0, 255, 0.5)");

      expect(pixelAt(opaque, 0, 0)).toStrictEqual(GREEN);
      expect(pixelAt(translucent, 0, 0)).toStrictEqual([0, 0, 255, 128]);

      opaque.release();
      translucent.release();
    });

    it("copies a decoded frame into a destination rectangle", async () => {
      const backend = createMemoryPixelBackend();
      const frame = await backend.decode(createRgbaFrameBlob(patternRaster()));
      const target = backend.createSurface(4, 4);
      target.fill("#000000");

      target.draw(
        frame,
        { sx: 0, sy: 0, sw: 2, sh: 2 },
        { dx: 1, dy: 1, dw: 2, dh: 2 }
      );

      expect(pixelAt(target, 0, 0)).toStrictEqual(BLACK);
      expect(pixelAt(target, 1, 1)).toStrictEqual(RED);
      expect(pixelAt(target, 2, 1)).toStrictEqual(GREEN);
      expect(pixelAt(target, 1, 2)).toStrictEqual(BLUE);
      expect(pixelAt(target, 2, 2)).toStrictEqual(YELLOW);

      frame.close();
      target.release();
    });

    it("scales a frame with nearest-neighbor sampling", async () => {
      const backend = createMemoryPixelBackend();
      const frame = await backend.decode(createRgbaFrameBlob(patternRaster()));
      const target = backend.createSurface(4, 4);

      target.draw(
        frame,
        { sx: 0, sy: 0, sw: 2, sh: 2 },
        { dx: 0, dy: 0, dw: 4, dh: 4 }
      );

      expect(pixelAt(target, 0, 0)).toStrictEqual(RED);
      expect(pixelAt(target, 3, 0)).toStrictEqual(GREEN);
      expect(pixelAt(target, 0, 3)).toStrictEqual(BLUE);
      expect(pixelAt(target, 3, 3)).toStrictEqual(YELLOW);

      frame.close();
      target.release();
    });

    it("clips a destination rectangle that starts outside the surface", async () => {
      const backend = createMemoryPixelBackend();
      const frame = await backend.decode(createRgbaFrameBlob(patternRaster()));
      const target = backend.createSurface(2, 2);
      target.fill("#000000");

      target.draw(
        frame,
        { sx: 0, sy: 0, sw: 2, sh: 2 },
        { dx: -1, dy: -1, dw: 2, dh: 2 }
      );

      expect(pixelAt(target, 0, 0)).toStrictEqual(YELLOW);
      expect(pixelAt(target, 1, 1)).toStrictEqual(BLACK);

      frame.close();
      target.release();
    });

    it("reads rows at an offset and transparently outside the surface", () => {
      const surface = createMemoryPixelBackend().createSurface(2, 2);
      surface.fill("#ff0000");

      const row = surface.readRows(1, 1);
      const above = surface.readRows(-1, 1);

      expect([...row]).toStrictEqual([...RED, ...RED]);
      expect([...above]).toStrictEqual([0, 0, 0, 0, 0, 0, 0, 0]);

      surface.release();
    });
  });

  describe("decoding", () => {
    it("crops a frame at decode time", async () => {
      const backend = createMemoryPixelBackend();
      const frame = await backend.decode(createRgbaFrameBlob(patternRaster()), {
        sx: 1,
        sy: 0,
        sw: 1,
        sh: 2,
      });
      const target = backend.createSurface(1, 2);

      target.draw(
        frame,
        { sx: 0, sy: 0, sw: 1, sh: 2 },
        { dx: 0, dy: 0, dw: 1, dh: 2 }
      );

      expect(frame.width).toBe(1);
      expect(frame.height).toBe(2);
      expect(pixelAt(target, 0, 0)).toStrictEqual(GREEN);
      expect(pixelAt(target, 0, 1)).toStrictEqual(YELLOW);

      frame.close();
      target.release();
    });

    it("clamps a crop rectangle to the frame bounds", async () => {
      const frame = await createMemoryPixelBackend().decode(
        createRgbaFrameBlob(patternRaster()),
        { sx: 1, sy: 1, sw: 10, sh: 10 }
      );

      expect(frame.width).toBe(1);
      expect(frame.height).toBe(1);

      frame.close();
    });

    it("rejects a crop that does not intersect the frame", async () => {
      await expect(
        createMemoryPixelBackend().decode(
          createRgbaFrameBlob(patternRaster()),
          { sx: 5, sy: 5, sw: 2, sh: 2 }
        )
      ).rejects.toThrow("Crop rectangle does not intersect the frame");
    });

    it("rejects blobs that are not Lasso test frames", async () => {
      const backend = createMemoryPixelBackend();

      await expect(backend.decode(new Blob(["nope"]))).rejects.toThrow(
        "Frame blob is too short"
      );
      await expect(
        backend.decode(new Blob([new Uint8Array(12)]))
      ).rejects.toThrow("Frame blob is not a Lasso test frame");
    });

    it("validates raw frame data before creating a blob", () => {
      expect(() =>
        createRgbaFrameBlob({
          width: 2,
          height: 2,
          data: new Uint8ClampedArray(4),
        })
      ).toThrow("RgbaFrame data must contain 16 bytes, received 4");
    });
  });

  describe("encoding", () => {
    it("reports the requested MIME when the encoder is supported", async () => {
      const surface = createMemoryPixelBackend().createSurface(1, 1);
      const blob = await surface.encode("image/webp", 0.8);

      expect(blob.type).toBe("image/webp");

      surface.release();
    });

    it("falls back to PNG for an unsupported MIME", async () => {
      const surface = createMemoryPixelBackend({
        supportedEncoders: ["image/png", "image/jpeg"],
      }).createSurface(1, 1);

      const webp = await surface.encode("image/webp");
      const png = await surface.encode("image/png");
      const jpeg = await surface.encode("image/jpeg");

      expect(webp.type).toBe("image/png");
      expect(png.type).toBe("image/png");
      expect(jpeg.type).toBe("image/jpeg");

      surface.release();
    });

    it("round-trips pixels through encode and decode", async () => {
      const backend = createMemoryPixelBackend();
      const source = backend.createSurface(1, 1);
      source.fill("#123456");
      const blob = await source.encode("image/png");
      const frame = await backend.decode(blob);
      const target = backend.createSurface(1, 1);

      target.draw(
        frame,
        { sx: 0, sy: 0, sw: 1, sh: 1 },
        { dx: 0, dy: 0, dw: 1, dh: 1 }
      );

      expect(blob.type).toBe("image/png");
      expect(pixelAt(target, 0, 0)).toStrictEqual([0x12, 0x34, 0x56, 255]);

      source.release();
      frame.close();
      target.release();
    });
  });

  describe("resource counters", () => {
    it("counts open and closed bitmaps exactly once", async () => {
      const backend = createMemoryPixelBackend();
      const blob = createRgbaFrameBlob(patternRaster());
      const first = await backend.decode(blob);
      const second = await backend.decode(blob, {
        sx: 0,
        sy: 0,
        sw: 1,
        sh: 1,
      });

      expect(backend.stats.openBitmaps).toBe(2);
      expect(backend.stats.closedBitmaps).toBe(0);

      first.close();
      first.close();
      second.close();

      expect(backend.stats.openBitmaps).toBe(2);
      expect(backend.stats.closedBitmaps).toBe(2);
      expect(backend.stats.activeBitmaps).toBe(0);
    });

    it("counts opened and released surfaces exactly once", () => {
      const backend = createMemoryPixelBackend();
      const first = backend.createSurface(1, 1);
      const second = backend.createSurface(2, 2);

      expect(backend.stats.openSurfaces).toBe(2);

      first.release();
      first.release();
      second.release();

      expect(backend.stats.openSurfaces).toBe(2);
      expect(backend.stats.releasedSurfaces).toBe(2);
      expect(backend.stats.activeSurfaces).toBe(0);
    });

    it("publishes an immutable snapshot for every change", () => {
      const snapshots: MemoryPixelStats[] = [];
      const backend = createMemoryPixelBackend({
        onStats: (stats) => {
          snapshots.push(stats);
        },
      });
      const surface = backend.createSurface(1, 1);
      surface.release();

      expect(snapshots.map((stats) => stats.openSurfaces)).toStrictEqual([
        1, 1,
      ]);
      expect(snapshots.map((stats) => stats.releasedSurfaces)).toStrictEqual([
        0, 1,
      ]);
    });

    it("rejects work after a surface is released", () => {
      const backend = createMemoryPixelBackend();
      const surface = backend.createSurface(1, 1);
      surface.release();

      expect(surface.width).toBe(0);
      expect(surface.height).toBe(0);
      expect(() => surface.fill("#ffffff")).toThrow(
        "Surface has been released"
      );
      expect(() => surface.readRows(0, 1)).toThrow("Surface has been released");
    });

    it("rejects a surface with an invalid size", () => {
      expect(() => createMemoryPixelBackend().createSurface(0, 1)).toThrow(
        "width must be a positive integer"
      );
    });
  });
});

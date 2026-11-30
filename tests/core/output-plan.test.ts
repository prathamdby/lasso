import { describe, expect, it } from "vitest";

import {
  BAND_BYTES,
  DEFAULT_JPEG_QUALITY,
  extensionForMime,
  JPEG_MAX_DIM,
  MAX_OUTPUT_DEVICE_ROWS,
  MAX_PNG_COMPRESSED_BYTES,
  PART_BYTES,
  planOutput,
  STRIP_BYTES,
  WEBP_MAX_DIM,
} from "../../src/core/output-plan";
import type {
  CanvasLimits,
  EncoderSupport,
  OutputPlan,
  PartsPlan,
  PngStreamPlan,
  SingleFramePlan,
} from "../../src/core/output-plan";

const MEBIBYTE = 1024 * 1024;

const CHROMIUM_LIMITS: CanvasLimits = {
  maxCanvasDim: 32_767,
  maxCanvasArea: 268_435_456,
};

const ALL_ENCODERS: EncoderSupport = { jpeg: true, webp: true };
const PNG_ONLY: EncoderSupport = { jpeg: false, webp: false };

const EXTENSION_BY_FORMAT = {
  jpeg: "jpg",
  png: "png",
  webp: "webp",
} as const;

const asPngStream = (plan: OutputPlan): PngStreamPlan => {
  expect(plan.kind).toBe("png-stream");
  if (plan.kind !== "png-stream") {
    throw new Error(`expected a png-stream plan, got ${plan.kind}`);
  }
  return plan;
};

const asParts = (plan: OutputPlan): PartsPlan => {
  expect(plan.kind).toBe("parts");
  if (plan.kind !== "parts") {
    throw new Error(`expected a parts plan, got ${plan.kind}`);
  }
  return plan;
};

const asSingle = (plan: OutputPlan): SingleFramePlan => {
  expect(plan.kind).toBe("single");
  if (plan.kind !== "single") {
    throw new Error(`expected a single plan, got ${plan.kind}`);
  }
  return plan;
};

describe("core/output-plan constants", () => {
  it("pins the byte budgets and format limits from the plan", () => {
    expect({
      bandBytes: BAND_BYTES,
      stripBytes: STRIP_BYTES,
      partBytes: PART_BYTES,
      maxOutputDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
      maxPngCompressedBytes: MAX_PNG_COMPRESSED_BYTES,
      webpMaxDim: WEBP_MAX_DIM,
      jpegMaxDim: JPEG_MAX_DIM,
      jpegQuality: DEFAULT_JPEG_QUALITY,
    }).toStrictEqual({
      bandBytes: 32 * MEBIBYTE,
      stripBytes: 4 * MEBIBYTE,
      partBytes: 128 * MEBIBYTE,
      maxOutputDeviceRows: 131_072,
      maxPngCompressedBytes: 256 * MEBIBYTE,
      webpMaxDim: 16_383,
      jpegMaxDim: 65_535,
      jpegQuality: 0.92,
    });
  });

  it("maps encoded MIME types to extensions (I20)", () => {
    expect(extensionForMime("image/png")).toBe("png");
    expect(extensionForMime("image/jpeg")).toBe("jpg");
    expect(extensionForMime("image/webp")).toBe("webp");
  });
});

describe("core/output-plan PNG streaming", () => {
  const cases = [
    { width: 3840, bandRows: 2184, stripRows: 273 },
    { width: 2560, bandRows: 3276, stripRows: 409 },
    { width: 1280, bandRows: 6553, stripRows: 819 },
  ] as const;

  it.each(cases)(
    "sizes a $width px band and strip from the byte budgets",
    ({ width, bandRows, stripRows }) => {
      const plan = asPngStream(
        planOutput({
          source: "fullpage",
          widthDev: width,
          format: "png",
          action: "save",
          limits: CHROMIUM_LIMITS,
          encoders: ALL_ENCODERS,
        })
      );

      const bandBytes = plan.bandRows * width * 4;
      expect({
        bandRows: plan.bandRows,
        stripRows: plan.stripRows,
        maxCompressedBytes: plan.maxCompressedBytes,
        maxDeviceRows: plan.maxDeviceRows,
        mime: plan.mime,
        extension: plan.extension,
        bandFits: bandBytes <= BAND_BYTES,
        bandIsFull: (plan.bandRows + 1) * width * 4 > BAND_BYTES,
        stripFits: plan.stripRows * width * 4 <= STRIP_BYTES,
        stripIsFull: (plan.stripRows + 1) * width * 4 > STRIP_BYTES,
      }).toStrictEqual({
        bandRows,
        stripRows,
        maxCompressedBytes: MAX_PNG_COMPRESSED_BYTES,
        maxDeviceRows: MAX_OUTPUT_DEVICE_ROWS,
        mime: "image/png",
        extension: "png",
        bandFits: true,
        bandIsFull: true,
        stripFits: true,
        stripIsFull: true,
      });
    }
  );

  it("[I1] streams PNG for a copy regardless of the requested format", () => {
    for (const format of ["png", "jpeg", "webp"] as const) {
      const plan = asPngStream(
        planOutput({
          source: "fullpage",
          widthDev: 1440,
          format,
          action: "copy",
          limits: CHROMIUM_LIMITS,
          encoders: PNG_ONLY,
        })
      );
      expect(plan.mime).toBe("image/png");
      expect(plan.extension).toBe("png");
      expect(plan.label).toBeUndefined();
    }
  });

  it("[I15] reports headroom over eight full RGBA bands", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 3840,
        format: "png",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
      })
    );

    expect(MAX_PNG_COMPRESSED_BYTES).toBe(8 * BAND_BYTES);
    expect(MAX_PNG_COMPRESSED_BYTES).toBeGreaterThan(BAND_BYTES);
    expect(plan.maxCompressedBytes).toBe(MAX_PNG_COMPRESSED_BYTES);
  });
});

describe("core/output-plan parts", () => {
  it("sizes JPEG parts from the 128 MiB budget", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: 3840,
        format: "jpeg",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
      })
    );

    // min(32767, floor(268435456 / 3840), floor(134217728 / 15360), 65535)
    expect(plan.partRows).toBe(8738);
    expect(plan.mime).toBe("image/jpeg");
    expect(plan.extension).toBe("jpg");
    expect(plan.widthDev).toBe(3840);
  });

  it("caps WebP parts at 16,383 rows", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: 1000,
        format: "webp",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
      })
    );

    // min(32767, 268435, 33554, 16383)
    expect(plan.partRows).toBe(WEBP_MAX_DIM);
    expect(plan.mime).toBe("image/webp");
    expect(plan.extension).toBe("webp");
  });

  it("caps JPEG parts at the canvas dimension, not WebP's limit", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: 100,
        format: "jpeg",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.partRows).toBe(CHROMIUM_LIMITS.maxCanvasDim);
  });

  it("takes the smallest of canvas area, part bytes, and format limit", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: 100,
        format: "jpeg",
        action: "save",
        limits: { maxCanvasDim: 32_767, maxCanvasArea: 50_000 },
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.partRows).toBe(500);
  });

  it("[I12] grows the first part canvas by the measured growth allowance", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: 1000,
        format: "jpeg",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
        measuredHeightCss: 1000,
        viewportHeightCss: 800,
        dpr: 1,
        widthCss: 1000,
      })
    );

    // stitchCanvasFor(1000, 800, 1, 1000) = 1250
    expect(plan.firstPartRows).toBe(1250);
    expect(plan.firstPartRows).toBeLessThan(plan.partRows);
  });

  it("[I12] clamps the first part canvas at the part cap", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: 1000,
        format: "webp",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
        measuredHeightCss: 40_000,
        viewportHeightCss: 800,
        dpr: 2,
        widthCss: 500,
      })
    );

    expect(plan.firstPartRows).toBe(plan.partRows);
    expect(plan.partRows).toBe(WEBP_MAX_DIM);
  });

  it("falls back to the part cap when the height is not measured yet", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: 1000,
        format: "jpeg",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.firstPartRows).toBe(plan.partRows);
  });
});

describe("core/output-plan width policy", () => {
  it("[I15] crops to the canvas width cap with a notice", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 20_000,
        format: "png",
        action: "save",
        limits: { maxCanvasDim: 16_384, maxCanvasArea: 268_435_456 },
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.widthDev).toBe(16_384);
    expect(plan.widthCropped).toBeTruthy();
    expect(plan.cropFromRight).toBeFalsy();
    expect(plan.notice).toBe("Cropped to 16,384 px wide");
  });

  it("[I15] crops from the right for RTL pages", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 20_000,
        format: "png",
        action: "save",
        limits: { maxCanvasDim: 16_384, maxCanvasArea: 268_435_456 },
        encoders: ALL_ENCODERS,
        rtl: true,
      })
    );

    expect(plan.cropFromRight).toBeTruthy();
    expect(plan.widthDev).toBe(16_384);
  });

  it("does not crop a width exactly at the cap", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 16_384,
        format: "png",
        action: "save",
        limits: { maxCanvasDim: 16_384, maxCanvasArea: 268_435_456 },
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.widthCropped).toBeFalsy();
    expect(plan.cropFromRight).toBeFalsy();
    expect(plan.notice).toBeUndefined();
  });

  it("[I15] caps the width at BAND_BYTES / 4 when the canvas is narrower", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 9_000_000,
        format: "png",
        action: "save",
        limits: { maxCanvasDim: 100_000_000, maxCanvasArea: 1e15 },
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.widthDev).toBe(8_388_608);
    expect(plan.notice).toBe("Cropped to 8,388,608 px wide");
  });

  it("applies the width policy to single frames too", () => {
    const plan = asSingle(
      planOutput({
        source: "single",
        widthDev: 20_000,
        format: "png",
        action: "save",
        limits: { maxCanvasDim: 16_384, maxCanvasArea: 268_435_456 },
        encoders: ALL_ENCODERS,
        rtl: true,
      })
    );

    expect(plan.widthDev).toBe(16_384);
    expect(plan.widthCropped).toBeTruthy();
    expect(plan.cropFromRight).toBeTruthy();
    expect(plan.notice).toBe("Cropped to 16,384 px wide");
  });
});

describe("core/output-plan format fallbacks", () => {
  it("[I15] falls back to PNG when WebP is wider than 16,383 px", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 16_384,
        format: "webp",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.mime).toBe("image/png");
    expect(plan.label).toBe("Saved PNG · too wide for WebP");
  });

  it("keeps WebP parts at exactly 16,383 px wide", () => {
    const plan = asParts(
      planOutput({
        source: "fullpage",
        widthDev: WEBP_MAX_DIM,
        format: "webp",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: ALL_ENCODERS,
      })
    );

    expect(plan.mime).toBe("image/webp");
  });

  it("falls back to PNG when the WebP encoder is unavailable", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 1000,
        format: "webp",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: { jpeg: true, webp: false },
      })
    );

    expect(plan.mime).toBe("image/png");
    expect(plan.label).toBe("Saved PNG · WebP not supported here");
    expect(plan.bandRows).toBe(Math.floor(BAND_BYTES / 4000));
  });

  it("falls back to PNG when the JPEG encoder is unavailable", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 1000,
        format: "jpeg",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: { jpeg: false, webp: true },
      })
    );

    expect(plan.mime).toBe("image/png");
    expect(plan.label).toBe("Saved PNG · JPEG not supported here");
  });

  it("uses native encode for a single frame in a supported format", () => {
    for (const format of ["png", "jpeg", "webp"] as const) {
      const plan = asSingle(
        planOutput({
          source: "single",
          widthDev: 1280,
          format,
          action: "save",
          limits: CHROMIUM_LIMITS,
          encoders: ALL_ENCODERS,
        })
      );
      expect(plan.extension).toBe(EXTENSION_BY_FORMAT[format]);
    }
  });

  it("falls back to PNG with a label for an unsupported single-frame WebP", () => {
    const plan = asSingle(
      planOutput({
        source: "single",
        widthDev: 1280,
        format: "webp",
        action: "save",
        limits: CHROMIUM_LIMITS,
        encoders: PNG_ONLY,
      })
    );

    expect(plan.mime).toBe("image/png");
    expect(plan.extension).toBe("png");
    expect(plan.label).toBe("Saved PNG · WebP not supported here");
  });

  it("[I1] forces PNG for a single-frame copy regardless of format", () => {
    for (const format of ["png", "jpeg", "webp"] as const) {
      const plan = asSingle(
        planOutput({
          source: "single",
          widthDev: 1280,
          format,
          action: "copy",
          limits: CHROMIUM_LIMITS,
          encoders: ALL_ENCODERS,
        })
      );
      expect(plan.mime).toBe("image/png");
      expect(plan.extension).toBe("png");
      expect(plan.label).toBeUndefined();
    }
  });

  it("combines a crop notice with a format fallback label", () => {
    const plan = asPngStream(
      planOutput({
        source: "fullpage",
        widthDev: 20_000,
        format: "webp",
        action: "save",
        limits: { maxCanvasDim: 16_384, maxCanvasArea: 268_435_456 },
        encoders: { jpeg: true, webp: false },
      })
    );

    expect(plan.label).toBe("Saved PNG · WebP not supported here");
    expect(plan.notice).toBe("Cropped to 16,384 px wide");
  });
});

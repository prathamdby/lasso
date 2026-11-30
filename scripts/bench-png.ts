import { createPngStream } from "../src/image/png/png-stream";

/*
 * PNG stream benchmark for Bun.
 *
 * Inputs are deliberately not uniform: each band alternates seeded noise,
 * photo-like gradients, and glyph-like runs, so the adaptive row filter has
 * real work to do. A second pattern is fully random RGB, the incompressible
 * bound used to size the 256 MiB compressed cap.
 *
 * Run `bun run bench:png` for the full sizes, or `bun run bench:png -- --quick`
 * for a short pass that is safe in CI.
 *
 * This bench reports encoding throughput, compressed size against the cap,
 * and peak RSS. It neither gates on nor enforces the cap; the compositor does
 * that at run time.
 */

interface BenchSize {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

type Pattern = "random" | "screenshot";

interface RunResult {
  readonly compressedBytes: number;
  readonly encodeMs: number;
  readonly peakRssBytes: number;
  readonly rawBytes: number;
  readonly rows: number;
}

const BYTES_PER_PIXEL = 4;
const MEBIBYTE = 1024 * 1024;
const MAX_COMPRESSED_BYTES = 256 * MEBIBYTE;
const GENERATOR_STRIP_ROWS = 64;
const RANDOM_MODULUS = 4_294_967_296;
const RANDOM_MULTIPLIER = 1_664_525;
const RANDOM_INCREMENT = 1_013_904_223;
const BYTE_RANGE = 256;

const FULL_SIZES: readonly BenchSize[] = [
  { label: "1280x40000", width: 1280, height: 40_000 },
  { label: "2560x80000", width: 2560, height: 80_000 },
  { label: "3840x20000", width: 3840, height: 20_000 },
];

const QUICK_SIZES: readonly BenchSize[] = [
  { label: "1280x2000", width: 1280, height: 2000 },
  { label: "2560x1000", width: 2560, height: 1000 },
  { label: "3840x1000", width: 3840, height: 1000 },
];

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const printUsage = (): void => {
  console.log("Usage: bun run bench:png [-- --quick]");
  console.log("");
  console.log("  --quick   run the short CI sizes instead of the full set");
  console.log("  --help    show this message");
};

const writePixel = (
  rgba: Uint8ClampedArray,
  offset: number,
  red: number,
  green: number,
  blue: number
): void => {
  rgba[offset] = red;
  rgba[offset + 1] = green;
  rgba[offset + 2] = blue;
  rgba[offset + 3] = 255;
};

/** Seeded noise, gradients, and glyph-like runs mixed across 160-row zones. */
const fillScreenshotStrip = (
  rgba: Uint8ClampedArray,
  width: number,
  startRow: number,
  rows: number,
  seed: number
): void => {
  for (let row = 0; row < rows; row += 1) {
    const y = startRow + row;
    const zone = Math.floor(y / 160) % 4;
    let noiseState = (y * 2_654_435_761 + seed) % RANDOM_MODULUS;

    for (let x = 0; x < width; x += 1) {
      const offset = (row * width + x) * BYTES_PER_PIXEL;
      noiseState =
        (noiseState * RANDOM_MULTIPLIER + RANDOM_INCREMENT) % RANDOM_MODULUS;
      const noise = Math.floor(noiseState / 65_536) % BYTE_RANGE;

      if (zone === 0) {
        const red = (Math.floor((x * BYTE_RANGE) / width) + y) % BYTE_RANGE;
        const green = (Math.floor((y * BYTE_RANGE) / 160) + x * 2) % BYTE_RANGE;
        writePixel(rgba, offset, red, green, BYTE_RANGE - 1 - red);
      } else if (zone === 1) {
        noiseState =
          (noiseState * RANDOM_MULTIPLIER + RANDOM_INCREMENT) % RANDOM_MODULUS;
        const green = Math.floor(noiseState / 65_536) % BYTE_RANGE;
        noiseState =
          (noiseState * RANDOM_MULTIPLIER + RANDOM_INCREMENT) % RANDOM_MODULUS;
        writePixel(
          rgba,
          offset,
          noise,
          green,
          Math.floor(noiseState / 65_536) % BYTE_RANGE
        );
      } else if (zone === 2) {
        const run = Math.floor(x / 6);
        const ink = (run + y) % 7 < 2;
        const background = (y * 3) % BYTE_RANGE;
        const red = ink ? 24 : background;
        const green = ink ? 32 : (background + 40) % BYTE_RANGE;
        const blue = ink ? 40 : (background + 80) % BYTE_RANGE;
        const dithered = (x + y) % 17 === 0 ? (red + 60) % BYTE_RANGE : red;
        writePixel(rgba, offset, dithered, green, blue);
      } else {
        writePixel(
          rgba,
          offset,
          (Math.floor((x * 128) / width) + Math.floor(noise / 2)) % BYTE_RANGE,
          (Math.floor((y * 96) / 160) + noise) % BYTE_RANGE,
          (200 + Math.floor(noise / 4)) % BYTE_RANGE
        );
      }
    }
  }
};

/** Incompressible RGB, the worst case for the compressed-size cap. */
const fillRandomStrip = (
  rgba: Uint8ClampedArray,
  width: number,
  startRow: number,
  rows: number,
  seed: number
): void => {
  let state = (seed + startRow * RANDOM_MULTIPLIER) % RANDOM_MODULUS;

  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const offset = (row * width + column) * BYTES_PER_PIXEL;
      state = (state * RANDOM_MULTIPLIER + RANDOM_INCREMENT) % RANDOM_MODULUS;
      const red = Math.floor(state / 65_536) % BYTE_RANGE;
      state = (state * RANDOM_MULTIPLIER + RANDOM_INCREMENT) % RANDOM_MODULUS;
      const green = Math.floor(state / 65_536) % BYTE_RANGE;
      state = (state * RANDOM_MULTIPLIER + RANDOM_INCREMENT) % RANDOM_MODULUS;
      writePixel(
        rgba,
        offset,
        red,
        green,
        Math.floor(state / 65_536) % BYTE_RANGE
      );
    }
  }
};

const runOne = (pattern: Pattern, size: BenchSize, seed: number): RunResult => {
  const stream = createPngStream({ width: size.width });
  const stripRows = Math.min(size.height, GENERATOR_STRIP_ROWS);
  const rgba = new Uint8ClampedArray(size.width * stripRows * BYTES_PER_PIXEL);
  let encodeMs = 0;
  let peakRssBytes = process.memoryUsage().rss;
  let row = 0;

  while (row < size.height) {
    const rows = Math.min(stripRows, size.height - row);
    if (pattern === "random") {
      fillRandomStrip(rgba, size.width, row, rows, seed);
    } else {
      fillScreenshotStrip(rgba, size.width, row, rows, seed);
    }

    const startedAt = performance.now();
    stream.writeRows(rgba, rows);
    encodeMs += performance.now() - startedAt;
    row += rows;
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  }

  const finishStartedAt = performance.now();
  const blob = stream.finish();
  encodeMs += performance.now() - finishStartedAt;

  if (stream.rowsWritten() !== size.height) {
    throw new Error(
      `bench-png: wrote ${stream.rowsWritten()} rows, expected ${size.height}`
    );
  }
  if (blob.type !== "image/png") {
    throw new Error(`bench-png: finish() returned ${blob.type}`);
  }

  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);

  return {
    compressedBytes: stream.compressedBytes(),
    encodeMs,
    peakRssBytes,
    rawBytes: size.width * size.height * BYTES_PER_PIXEL,
    rows: stream.rowsWritten(),
  };
};

const formatLine = (
  pattern: Pattern,
  size: BenchSize,
  result: RunResult
): string => {
  const seconds = result.encodeMs / 1000;
  const rawMebibytes = result.rawBytes / MEBIBYTE;
  const throughput = seconds === 0 ? 0 : rawMebibytes / seconds;
  const compressedMebibytes = result.compressedBytes / MEBIBYTE;
  const capPercent = (result.compressedBytes / MAX_COMPRESSED_BYTES) * 100;
  const capState =
    result.compressedBytes > MAX_COMPRESSED_BYTES ? "OVER" : "ok";
  const peakMebibytes = result.peakRssBytes / MEBIBYTE;

  return [
    pattern.padEnd(10),
    size.label.padEnd(12),
    `${seconds.toFixed(2)} s`.padStart(9),
    `${throughput.toFixed(1)} MB/s`.padStart(12),
    `${compressedMebibytes.toFixed(1)} MiB ${capPercent.toFixed(1)}% ${capState}`.padStart(
      22
    ),
    `${peakMebibytes.toFixed(0)} MiB RSS`.padStart(14),
  ].join("  ");
};

const main = (args: readonly string[]): void => {
  if (args.includes("--help")) {
    printUsage();
    return;
  }

  const unknown = args.filter((arg) => arg !== "--quick");
  if (unknown.length > 0) {
    throw new Error(`unknown argument "${unknown[0] ?? ""}"`);
  }

  const quick = args.includes("--quick");
  const sizes = quick ? QUICK_SIZES : FULL_SIZES;

  console.log(
    `Lasso PNG stream benchmark (${quick ? "quick" : "full"}, ${sizes.length} sizes x 2 patterns)`
  );
  console.log("adaptive filtering, fflate level 3, 8-bit RGB, cap 256 MiB\n");
  console.log(
    [
      "pattern".padEnd(10),
      "size".padEnd(12),
      "encode".padStart(9),
      "raw".padStart(12),
      "compressed / cap".padStart(22),
      "memory".padStart(14),
    ].join("  ")
  );

  for (const size of sizes) {
    for (const pattern of ["screenshot", "random"] as const) {
      const result = runOne(pattern, size, 20_261_130);
      console.log(formatLine(pattern, size, result));
    }
  }

  console.log(
    "\nNote: RSS includes retained compressed chunks; the compositor caps compressed output, not raw rows."
  );
};

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`bench-png: ${errorMessage(error)}`);
  process.exitCode = 1;
}

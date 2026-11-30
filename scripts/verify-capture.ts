import { readFile } from "node:fs/promises";

import { unzlibSync } from "fflate";

type Expectation = "shutter" | "tall-40k";

interface Options {
  file: string;
  expect: Expectation;
  dpr: number;
}

interface DecodedPng {
  channels: 3 | 4;
  height: number;
  pixels: Uint8Array;
  width: number;
}

interface PngHeader {
  bitDepth: number;
  colorType: number;
  height: number;
  interlace: number;
  width: number;
}

const USAGE =
  "Usage: bun run verify:capture <file.png> --expect shutter|tall-40k [--dpr <n>]";
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const SHUTTER_TOLERANCE = 4;
const TALL_HEIGHT_CSS = 40_000;
const TALL_MARKER_COLUMNS_CSS = 8;
const MARKER_BLUE = 0x5a;
const MARKER_BLUE_TOLERANCE = 2;
const OPAQUE_ALPHA_MIN = 250;
const SHUTTER_PALETTE = [
  { blue: 0x42, green: 0xd7, red: 0xf5 },
  { blue: 0xd6, green: 0xa7, red: 0x3f },
] as const;

const parseDpr = (raw: string | undefined): number => {
  if (raw === undefined) {
    throw new Error("--dpr requires a value");
  }

  const dpr = Number(raw);

  if (!Number.isFinite(dpr) || dpr <= 0 || dpr > 8) {
    throw new Error(`--dpr must be a positive number up to 8, got "${raw}"`);
  }

  return dpr;
};

const parseExpectation = (raw: string | undefined): Expectation => {
  if (raw === "shutter" || raw === "tall-40k") {
    return raw;
  }

  throw new Error(
    `--expect must be "shutter" or "tall-40k", got "${raw ?? ""}"`
  );
};

const parseArguments = (args: readonly string[]): Options | null => {
  let file: string | null = null;
  let expectation: Expectation | null = null;
  let dpr = 1;
  let index = 0;

  while (index < args.length) {
    const argument = args[index];

    if (argument === undefined) {
      break;
    }

    if (argument === "--help" || argument === "-h") {
      return null;
    }

    if (argument === "--expect") {
      expectation = parseExpectation(args[index + 1]);
      index += 2;
      continue;
    }

    if (argument.startsWith("--expect=")) {
      expectation = parseExpectation(argument.slice("--expect=".length));
      index += 1;
      continue;
    }

    if (argument === "--dpr") {
      dpr = parseDpr(args[index + 1]);
      index += 2;
      continue;
    }

    if (argument.startsWith("--dpr=")) {
      dpr = parseDpr(argument.slice("--dpr=".length));
      index += 1;
      continue;
    }

    if (argument.startsWith("-")) {
      throw new Error(`Unknown option "${argument}"\n${USAGE}`);
    }

    if (file !== null) {
      throw new Error(`Expected one PNG path, got "${file}" and "${argument}"`);
    }

    file = argument;
    index += 1;
  }

  if (file === null) {
    throw new Error(`Missing PNG path\n${USAGE}`);
  }

  if (expectation === null) {
    throw new Error(`Missing --expect\n${USAGE}`);
  }

  return { dpr, expect: expectation, file };
};

const hasPngSignature = (bytes: Uint8Array): boolean =>
  bytes[0] === PNG_SIGNATURE[0] &&
  bytes[1] === PNG_SIGNATURE[1] &&
  bytes[2] === PNG_SIGNATURE[2] &&
  bytes[3] === PNG_SIGNATURE[3] &&
  bytes[4] === PNG_SIGNATURE[4] &&
  bytes[5] === PNG_SIGNATURE[5] &&
  bytes[6] === PNG_SIGNATURE[6] &&
  bytes[7] === PNG_SIGNATURE[7];

const parseHeader = (view: DataView, offset: number): PngHeader => {
  const width = view.getUint32(offset);
  const height = view.getUint32(offset + 4);
  const bitDepth = view.getUint8(offset + 8);
  const colorType = view.getUint8(offset + 9);
  const compression = view.getUint8(offset + 10);
  const filter = view.getUint8(offset + 11);
  const interlace = view.getUint8(offset + 12);

  if (width === 0 || height === 0) {
    throw new Error(`PNG has an empty image: ${width}x${height}`);
  }

  if (bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth ${bitDepth}; expected 8`);
  }

  if (colorType !== 2 && colorType !== 6) {
    throw new Error(
      `Unsupported PNG color type ${colorType}; expected RGB (2) or RGBA (6)`
    );
  }

  if (compression !== 0 || filter !== 0) {
    throw new Error("Unsupported PNG compression or filter method");
  }

  if (interlace !== 0) {
    throw new Error(
      "Interlaced PNGs are not supported; save a non-interlaced PNG"
    );
  }

  return { bitDepth, colorType, height, interlace, width };
};

const concatParts = (parts: readonly Uint8Array[]): Uint8Array => {
  let total = 0;

  for (const part of parts) {
    total += part.length;
  }

  const combined = new Uint8Array(total);
  let offset = 0;

  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }

  return combined;
};

const wrap8 = (value: number): number => ((value % 256) + 256) % 256;

const paeth = (left: number, up: number, upLeft: number): number => {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);

  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) {
    return left;
  }

  if (distanceUp <= distanceUpLeft) {
    return up;
  }

  return upLeft;
};

const unfilter = (
  inflated: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4
): Uint8Array => {
  const stride = width * channels;
  const expected = (stride + 1) * height;

  if (inflated.length !== expected) {
    throw new Error(
      `Inflated PNG size ${inflated.length} does not match ${expected}`
    );
  }

  const pixels = new Uint8Array(stride * height);

  for (let y = 0; y < height; y += 1) {
    const sourceRow = y * (stride + 1);
    const filter = inflated[sourceRow] ?? 0;
    const targetRow = y * stride;
    const previousRow = targetRow - stride;

    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[sourceRow + 1 + x] ?? 0;
      const left = x >= channels ? (pixels[targetRow + x - channels] ?? 0) : 0;
      const up = y > 0 ? (pixels[previousRow + x] ?? 0) : 0;
      const upLeft =
        y > 0 && x >= channels ? (pixels[previousRow + x - channels] ?? 0) : 0;
      let prediction = 0;

      switch (filter) {
        case 0: {
          prediction = 0;
          break;
        }
        case 1: {
          prediction = left;
          break;
        }
        case 2: {
          prediction = up;
          break;
        }
        case 3: {
          prediction = Math.floor((left + up) / 2);
          break;
        }
        case 4: {
          prediction = paeth(left, up, upLeft);
          break;
        }
        default: {
          throw new Error(`Unsupported PNG filter ${filter} in row ${y}`);
        }
      }

      pixels[targetRow + x] = wrap8(raw + prediction);
    }
  }

  return pixels;
};

const decodePng = (bytes: Uint8Array): DecodedPng => {
  if (!hasPngSignature(bytes)) {
    throw new Error("Not a PNG file: signature mismatch");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idatParts: Uint8Array[] = [];
  let header: PngHeader | null = null;
  let offset = PNG_SIGNATURE.length;

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCodePoint(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > bytes.length) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }

    if (type === "IHDR") {
      if (header !== null) {
        throw new Error("PNG contains more than one IHDR chunk");
      }

      if (length < 13) {
        throw new Error(`PNG IHDR chunk is too short (${length} bytes)`);
      }

      header = parseHeader(view, dataStart);
    } else if (type === "IDAT") {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (header === null) {
    throw new Error("PNG has no IHDR chunk");
  }

  if (idatParts.length === 0) {
    throw new Error("PNG has no IDAT chunk");
  }

  const channels = header.colorType === 6 ? 4 : 3;
  let inflated: Uint8Array;

  try {
    inflated = unzlibSync(concatParts(idatParts));
  } catch (error) {
    throw new Error("Could not inflate PNG IDAT data", { cause: error });
  }

  return {
    channels,
    height: header.height,
    pixels: unfilter(inflated, header.width, header.height, channels),
    width: header.width,
  };
};

const readPng = async (file: string): Promise<DecodedPng> => {
  const bytes = await readFile(file);

  return decodePng(bytes);
};

const nearPalette = (red: number, green: number, blue: number): boolean => {
  for (const color of SHUTTER_PALETTE) {
    if (
      Math.abs(red - color.red) <= SHUTTER_TOLERANCE &&
      Math.abs(green - color.green) <= SHUTTER_TOLERANCE &&
      Math.abs(blue - color.blue) <= SHUTTER_TOLERANCE
    ) {
      return true;
    }
  }

  return false;
};

const assertOpaque = (
  pixels: Uint8Array,
  channels: 3 | 4,
  offset: number,
  x: number,
  y: number
): void => {
  if (channels === 4) {
    const alpha = pixels[offset + 3] ?? 0;

    if (alpha < OPAQUE_ALPHA_MIN) {
      throw new Error(`Transparent pixel at (${x}, ${y}): alpha ${alpha}`);
    }
  }
};

const checkShutter = (png: DecodedPng): string => {
  const { width, height, channels, pixels } = png;

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * width * channels;

    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + x * channels;
      const red = pixels[offset] ?? 0;
      const green = pixels[offset + 1] ?? 0;
      const blue = pixels[offset + 2] ?? 0;

      assertOpaque(pixels, channels, offset, x, y);

      if (!nearPalette(red, green, blue)) {
        throw new Error(
          `Overlay or non-palette pixel at (${x}, ${y}): rgb(${red}, ${green}, ${blue}) is not #f5d742 or #3fa7d6 within ±${SHUTTER_TOLERANCE}`
        );
      }
    }
  }

  return `shutter: ${width}x${height}, every pixel matches the shutter palette`;
};

const markerAtRow = (png: DecodedPng, y: number, columns: number): number => {
  const rowStart = y * png.width * png.channels;
  let marker = -1;

  for (let x = 0; x < columns; x += 1) {
    const offset = rowStart + x * png.channels;
    const red = png.pixels[offset] ?? 0;
    const green = png.pixels[offset + 1] ?? 0;
    const blue = png.pixels[offset + 2] ?? 0;

    assertOpaque(png.pixels, png.channels, offset, x, y);

    if (Math.abs(blue - MARKER_BLUE) > MARKER_BLUE_TOLERANCE) {
      throw new Error(
        `tall-40k: marker column is not blue at (${x}, ${y}): rgb(${red}, ${green}, ${blue})`
      );
    }

    const value = red + green * 256;

    if (marker === -1) {
      marker = value;
    } else if (marker !== value) {
      throw new Error(
        `tall-40k: marker column is inconsistent at row ${y}: ${marker} vs ${value}`
      );
    }
  }

  return marker;
};

const assertTallRow = (
  png: DecodedPng,
  y: number,
  columns: number,
  dpr: number,
  tolerance: number
): number => {
  const marker = markerAtRow(png, y, columns);
  const expected = Math.floor(y / dpr);

  if (Math.abs(marker - expected) > tolerance) {
    throw new Error(
      `tall-40k: row ${y} has marker ${marker}, expected ${expected} (±${tolerance})`
    );
  }

  if (y === 0 && marker !== 0) {
    throw new Error(`tall-40k: first row marker is ${marker}, expected 0`);
  }

  return marker;
};

const checkTallPalette = (
  png: DecodedPng,
  y: number,
  columns: number
): void => {
  const rowStart = y * png.width * png.channels;

  for (let x = columns; x < png.width; x += 1) {
    const offset = rowStart + x * png.channels;
    const red = png.pixels[offset] ?? 0;
    const green = png.pixels[offset + 1] ?? 0;
    const blue = png.pixels[offset + 2] ?? 0;

    assertOpaque(png.pixels, png.channels, offset, x, y);

    if (!nearPalette(red, green, blue)) {
      throw new Error(
        `tall-40k: non-palette pixel at (${x}, ${y}): rgb(${red}, ${green}, ${blue})`
      );
    }
  }
};

const checkTall = (png: DecodedPng, dpr: number): string => {
  const expectedHeight = Math.round(TALL_HEIGHT_CSS * dpr);

  if (png.height !== expectedHeight) {
    throw new Error(
      `tall-40k: IHDR.height is ${png.height}, expected ${expectedHeight} (40000 x ${dpr})`
    );
  }

  const markerColumns = Math.max(
    1,
    Math.min(png.width, Math.round(TALL_MARKER_COLUMNS_CSS * dpr))
  );

  if (markerColumns === png.width) {
    throw new Error("tall-40k: image is only the marker column");
  }

  const tolerance = Number.isInteger(dpr) ? 0 : 1;
  let previousMarker = -1;
  let lastMarker = -1;

  for (let y = 0; y < png.height; y += 1) {
    const marker = assertTallRow(png, y, markerColumns, dpr, tolerance);

    if (previousMarker !== -1) {
      if (marker < previousMarker) {
        throw new Error(
          `tall-40k: markers are not monotone at row ${y}: ${previousMarker} then ${marker}`
        );
      }

      if (marker - previousMarker > 2) {
        throw new Error(
          `tall-40k: marker gap at row ${y}: ${previousMarker} then ${marker}`
        );
      }
    }

    previousMarker = marker;
    lastMarker = marker;
    checkTallPalette(png, y, markerColumns);
  }

  if (lastMarker !== TALL_HEIGHT_CSS - 1) {
    throw new Error(
      `tall-40k: last row marker is ${lastMarker}, expected ${TALL_HEIGHT_CSS - 1}`
    );
  }

  return `tall-40k: ${png.width}x${png.height} at dpr ${dpr}, markers 0..${lastMarker}, palette outside the 8 px column`;
};

const run = async (): Promise<void> => {
  const options = parseArguments(process.argv.slice(2));

  if (options === null) {
    console.log(USAGE);
    return;
  }

  const png = await readPng(options.file);
  const summary =
    options.expect === "shutter"
      ? checkShutter(png)
      : checkTall(png, options.dpr);

  console.log(`${options.file}: ${summary}`);
};

try {
  await run();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown error";
  console.error(`verify-capture: ${message}`);
  process.exitCode = 1;
}

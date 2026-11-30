/*
 * CRC-32 as used by PNG (ISO 3309, reflected polynomial 0xEDB88320), computed
 * without bitwise operators. The 32-bit register is held as four byte lanes and
 * every exclusive-or is a lookup in a 64 KiB table, so the arithmetic stays
 * exact and the lint rule stays satisfied.
 */

const BYTE_RANGE = 256;
const BYTE_MAX = 255;
const CRC_BITS = 8;
const CRC_TABLE_LENGTH = 256;
const XOR_TABLE_LENGTH = 65_536;
const UNSIGNED_32_RANGE = 4_294_967_296;
const LANE_1_SCALE = 256;
const LANE_2_SCALE = 65_536;
const LANE_3_SCALE = 16_777_216;
const CRC32_POLYNOMIAL = 0xed_b8_83_20;

const POLYNOMIAL_LANE_0 = CRC32_POLYNOMIAL % BYTE_RANGE;
const POLYNOMIAL_LANE_1 =
  Math.floor(CRC32_POLYNOMIAL / LANE_1_SCALE) % BYTE_RANGE;
const POLYNOMIAL_LANE_2 =
  Math.floor(CRC32_POLYNOMIAL / LANE_2_SCALE) % BYTE_RANGE;
const POLYNOMIAL_LANE_3 =
  Math.floor(CRC32_POLYNOMIAL / LANE_3_SCALE) % BYTE_RANGE;

const buildXorTable = (): Uint8Array => {
  const table = new Uint8Array(XOR_TABLE_LENGTH);
  for (let left = 0; left < BYTE_RANGE; left += 1) {
    for (let right = 0; right < BYTE_RANGE; right += 1) {
      let value = 0;
      let place = 1;
      let leftBits = left;
      let rightBits = right;
      for (let bit = 0; bit < CRC_BITS; bit += 1) {
        if (leftBits % 2 !== rightBits % 2) {
          value += place;
        }
        leftBits = Math.floor(leftBits / 2);
        rightBits = Math.floor(rightBits / 2);
        place *= 2;
      }
      table[left * BYTE_RANGE + right] = value;
    }
  }
  return table;
};

const XOR_TABLE = buildXorTable();

const xor8 = (left: number, right: number): number =>
  XOR_TABLE[left * BYTE_RANGE + right] ?? 0;

const xor32 = (value: number): number =>
  xor8(value % BYTE_RANGE, POLYNOMIAL_LANE_0) +
  LANE_1_SCALE *
    xor8(Math.floor(value / LANE_1_SCALE) % BYTE_RANGE, POLYNOMIAL_LANE_1) +
  LANE_2_SCALE *
    xor8(Math.floor(value / LANE_2_SCALE) % BYTE_RANGE, POLYNOMIAL_LANE_2) +
  LANE_3_SCALE *
    xor8(Math.floor(value / LANE_3_SCALE) % BYTE_RANGE, POLYNOMIAL_LANE_3);

const buildCrcLanes = (): readonly [
  Uint8Array,
  Uint8Array,
  Uint8Array,
  Uint8Array,
] => {
  const lane0 = new Uint8Array(CRC_TABLE_LENGTH);
  const lane1 = new Uint8Array(CRC_TABLE_LENGTH);
  const lane2 = new Uint8Array(CRC_TABLE_LENGTH);
  const lane3 = new Uint8Array(CRC_TABLE_LENGTH);
  for (let index = 0; index < CRC_TABLE_LENGTH; index += 1) {
    let value = index;
    for (let bit = 0; bit < CRC_BITS; bit += 1) {
      const isOdd = value % 2 === 1;
      value = Math.floor(value / 2);
      if (isOdd) {
        value = xor32(value);
      }
    }
    lane0[index] = value % BYTE_RANGE;
    lane1[index] = Math.floor(value / LANE_1_SCALE) % BYTE_RANGE;
    lane2[index] = Math.floor(value / LANE_2_SCALE) % BYTE_RANGE;
    lane3[index] = Math.floor(value / LANE_3_SCALE) % BYTE_RANGE;
  }
  return [lane0, lane1, lane2, lane3];
};

const [CRC_LANE_0, CRC_LANE_1, CRC_LANE_2, CRC_LANE_3] = buildCrcLanes();

/**
 * Mutable CRC-32 register, split into four byte lanes. Call `update` for every
 * chunk and `finish` once; `finish` does not mutate the state.
 */
export class Crc32State {
  #lane0: number;
  #lane1: number;
  #lane2: number;
  #lane3: number;

  constructor(
    lane0: number = BYTE_MAX,
    lane1: number = BYTE_MAX,
    lane2: number = BYTE_MAX,
    lane3: number = BYTE_MAX
  ) {
    this.#lane0 = lane0;
    this.#lane1 = lane1;
    this.#lane2 = lane2;
    this.#lane3 = lane3;
  }

  static fromCrc(crc: number): Crc32State {
    const normalized =
      ((crc % UNSIGNED_32_RANGE) + UNSIGNED_32_RANGE) % UNSIGNED_32_RANGE;
    return new Crc32State(
      BYTE_MAX - (normalized % BYTE_RANGE),
      BYTE_MAX - (Math.floor(normalized / LANE_1_SCALE) % BYTE_RANGE),
      BYTE_MAX - (Math.floor(normalized / LANE_2_SCALE) % BYTE_RANGE),
      BYTE_MAX - (Math.floor(normalized / LANE_3_SCALE) % BYTE_RANGE)
    );
  }

  update(bytes: Uint8Array): void {
    let lane0 = this.#lane0;
    let lane1 = this.#lane1;
    let lane2 = this.#lane2;
    let lane3 = this.#lane3;
    for (const byte of bytes) {
      const index = xor8(lane0, byte);
      lane0 = xor8(CRC_LANE_0[index] ?? 0, lane1);
      lane1 = xor8(CRC_LANE_1[index] ?? 0, lane2);
      lane2 = xor8(CRC_LANE_2[index] ?? 0, lane3);
      lane3 = CRC_LANE_3[index] ?? 0;
    }
    this.#lane0 = lane0;
    this.#lane1 = lane1;
    this.#lane2 = lane2;
    this.#lane3 = lane3;
  }

  finish(): number {
    return (
      BYTE_MAX -
      this.#lane0 +
      LANE_1_SCALE * (BYTE_MAX - this.#lane1) +
      LANE_2_SCALE * (BYTE_MAX - this.#lane2) +
      LANE_3_SCALE * (BYTE_MAX - this.#lane3)
    );
  }
}

export const crc32Init = (): Crc32State => new Crc32State();

export const crc32Update = (state: Crc32State, bytes: Uint8Array): void => {
  state.update(bytes);
};

export const crc32Finish = (state: Crc32State): number => state.finish();

/**
 * Returns the unsigned CRC-32 of `bytes`. An optional `seed` is a previously
 * finished CRC; `crc32(b, crc32(a))` equals `crc32` of `a` followed by `b`.
 */
export const crc32 = (bytes: Uint8Array, seed = 0): number => {
  const state = Crc32State.fromCrc(seed);
  state.update(bytes);
  return state.finish();
};

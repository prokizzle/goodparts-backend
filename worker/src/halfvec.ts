/** pgvector's halfvec binary send format and its binary16 cast rounding. */

const HALFVEC_HEADER_BYTES = 4;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** The binary16 bits nearest `value` after float32 rounding, ties to even. */
function toHalfBits(value: number): number {
  f32[0] = value;
  const bits = u32[0] as number;
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  let mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | 0x7c00 | (mantissa === 0 ? 0 : 0x200);
  const halfExponent = exponent - 127 + 15;
  if (halfExponent >= 0x1f) return sign | 0x7c00;
  if (halfExponent <= 0) {
    if (halfExponent < -10) return sign;
    mantissa |= 0x800000;
    const shift = 14 - halfExponent;
    let half = mantissa >>> shift;
    const rest = mantissa & ((1 << shift) - 1);
    const halfway = 1 << (shift - 1);
    if (rest > halfway || (rest === halfway && (half & 1) === 1)) half++;
    return sign | half;
  }
  let half = sign | (halfExponent << 10) | (mantissa >>> 13);
  const rest = mantissa & 0x1fff;
  // A carry out of the mantissa moves into the exponent, which is the correct rounding.
  if (rest > 0x1000 || (rest === 0x1000 && (half & 1) === 1)) half++;
  return half;
}

function fromHalfBits(half: number): number {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const mantissa = half & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 0x1f) return mantissa === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

/** `value` as the nearest binary16, the rounding a halfvec cast applies. */
export function halfRound(value: number): number {
  return fromHalfBits(toHalfBits(value));
}

/** A `halfvec_send` value as numbers. Throws when its length disagrees with its dimension. */
export function decodeHalfvec(bytes: Uint8Array): Float32Array {
  if (bytes.length < HALFVEC_HEADER_BYTES) throw new Error("halfvec: truncated header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dimension = view.getUint16(0);
  if (bytes.length !== HALFVEC_HEADER_BYTES + 2 * dimension) throw new Error("halfvec: length does not match dimension");
  const out = new Float32Array(dimension);
  for (let i = 0; i < dimension; i++) out[i] = fromHalfBits(view.getUint16(HALFVEC_HEADER_BYTES + 2 * i));
  return out;
}

/** `values` in `halfvec_send` format, each rounded to binary16. For tests and fixtures. */
export function encodeHalfvec(values: readonly number[]): Uint8Array {
  const out = new Uint8Array(HALFVEC_HEADER_BYTES + 2 * values.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, values.length);
  values.forEach((value, i) => {
    view.setUint16(HALFVEC_HEADER_BYTES + 2 * i, toHalfBits(value));
  });
  return out;
}

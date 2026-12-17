// World conventions
//   +y up. Swell travels toward -z (shore is at -z). Offshore boundary at z = +LZ/2.
//   A surfer facing shore looks down -z, so their right hand is +x.
//   Mavericks is (mostly) a right: the reef ridge peels toward +x, into the channel.
export const G = 9.81;
export const RHO = 1025; // seawater kg/m^3

export const DOMAIN = {
  W: 900,   // across-shore width (x), m
  LZ: 1998, // on/offshore length (z), m (666 cells)
  DX: 3,    // grid spacing, m
};
DOMAIN.NX = Math.round(DOMAIN.W / DOMAIN.DX);
DOMAIN.NZ = Math.round(DOMAIN.LZ / DOMAIN.DX);

// Cell-center coordinates
export const cellX = (i) => -DOMAIN.W / 2 + (i + 0.5) * DOMAIN.DX;
export const cellZ = (j) => -DOMAIN.LZ / 2 + (j + 0.5) * DOMAIN.DX;

// Small deterministic PRNG so runs are reproducible
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
export const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const lerp = (a, b, t) => a + (b - a) * t;

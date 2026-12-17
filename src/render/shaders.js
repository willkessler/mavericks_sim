// GLSL shared between sky, simulated water, and the analytic far-field ocean.
export const SKY_GLSL = /* glsl */ `
uniform vec3 uSunDir;
vec3 skyColor(vec3 d) {
  float y = d.y;
  vec3 zenith = vec3(0.12, 0.30, 0.62);
  vec3 horizon = vec3(0.70, 0.78, 0.86);
  vec3 c = mix(horizon, zenith, pow(clamp(y, 0.0, 1.0), 0.42));
  float sd = max(dot(d, uSunDir), 0.0);
  c += vec3(1.0, 0.82, 0.58) * (pow(sd, 5.0) * 0.22 + pow(sd, 48.0) * 0.55);
  c += vec3(1.0, 0.95, 0.85) * smoothstep(0.99955, 0.9999, sd) * 12.0;
  if (y < 0.0) c = mix(c, vec3(0.06, 0.13, 0.17), clamp(-y * 10.0, 0.0, 1.0));
  return c;
}`;

export const NOISE_GLSL = /* glsl */ `
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), f.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + 1.7; a *= 0.5; } return s; }`;

// Fragment shading for any water surface. Inputs via varyings.
export const WATER_FRAG = /* glsl */ `
varying vec3 vWorld;
varying vec3 vNormal;
varying float vFoam;
varying float vCurl;
varying float vDepth;
uniform float uTime;
uniform float uContours;
uniform float uChop;
uniform vec3 uFogColor;
uniform float uFogDensity;
${SKY_GLSL}
${NOISE_GLSL}
void main() {
  vec3 Ng = normalize(vNormal);
  if (!gl_FrontFacing) Ng = -Ng;
  // wind chop / micro-ripples
  vec2 q = vWorld.xz * 0.32 + vec2(uTime * 0.21, uTime * 0.16);
  float e = 0.12;
  float h0 = fbm(q), hx = fbm(q + vec2(e, 0.0)), hz = fbm(q + vec2(0.0, e));
  vec2 q2 = vWorld.xz * 1.3 - vec2(uTime * 0.5, uTime * 0.37);
  float g0 = vnoise(q2), gx = vnoise(q2 + vec2(e, 0.0)), gz = vnoise(q2 + vec2(0.0, e));
  vec3 rip = vec3(-(hx - h0) / e * 0.17 - (gx - g0) / e * 0.06, 0.0, -(hz - h0) / e * 0.17 - (gz - g0) / e * 0.06);
  float camDist = length(cameraPosition - vWorld);
  vec3 N = normalize(Ng + rip * uChop * (1.0 - clamp(vFoam, 0.0, 1.0) * 0.8) * exp(-camDist / 260.0));
  vec3 V = normalize(cameraPosition - vWorld);
  float ndv = max(dot(N, V), 0.0);
  float F = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
  vec3 R = reflect(-V, N); R.y = abs(R.y) + 0.02;
  vec3 refl = skyColor(normalize(R));
  // far away the chop is below pixel size: treat it as roughness (lower, duller reflection)
  // instead of a mirror, or the sea goes milky-white when seen from the bluff
  float rough = smoothstep(120.0, 900.0, camDist);
  F *= mix(1.0, 0.38, rough);
  refl = mix(refl, vec3(0.30, 0.39, 0.48), rough * 0.7);
  vec3 deep = vec3(0.012, 0.055, 0.085), mid = vec3(0.025, 0.14, 0.16);
  vec3 body = mix(mid, deep, smoothstep(5.0, 28.0, vDepth));
  float sunN = max(dot(Ng, uSunDir), 0.0);
  body *= 0.5 + 0.7 * sunN;
  // translucency: light through thin crests and pitching lips when looking toward the sun
  float toward = pow(max(dot(-V, uSunDir), 0.0), 2.0);
  float thin = 0.22 * smoothstep(0.5, 7.0, vWorld.y) + 1.1 * vCurl;
  vec3 sss = vec3(0.06, 0.55, 0.48) * thin * (0.25 + 1.2 * toward) * (0.6 + 0.4 * (1.0 - Ng.y));
  vec3 col = mix(body + sss, refl, F);
  col += vec3(1.0, 0.88, 0.7) * pow(max(dot(R, uSunDir), 0.0), 700.0) * 5.0 * (1.0 - clamp(vFoam, 0.0, 1.0));
  // foam: streaky, textured, lit
  float fn = fbm(vWorld.xz * 0.45 + vec2(uTime * 0.07, -uTime * 0.05));
  float fn2 = vnoise(vWorld.xz * 2.2 + uTime * 0.3);
  float fm = smoothstep(0.04, 0.45, clamp(vFoam * 1.8, 0.0, 1.8) * (0.5 + 0.7 * fn) * (0.8 + 0.3 * fn2));
  vec3 foamCol = vec3(0.94, 0.965, 0.975) * (0.7 + 0.4 * sunN + 0.12 * toward) * (0.86 + 0.14 * fn2);
  col = mix(col, foamCol, fm);
  if (uContours > 0.5) {
    float c = abs(fract(vDepth / 2.0) - 0.5);
    col = mix(col, vec3(1.0, 0.75, 0.2), (1.0 - smoothstep(0.0, 0.035, c)) * 0.75);
  }
  float dist = length(cameraPosition - vWorld);
  float fog = 1.0 - exp(-pow(dist * uFogDensity, 1.4));
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

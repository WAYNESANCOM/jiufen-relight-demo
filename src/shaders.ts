export const VERTEX_SHADER = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const FRAGMENT_SHADER = /* glsl */ `
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uBase;
uniform sampler2D uDepth;
uniform sampler2D uNormal;
uniform sampler2D uLight0;
uniform sampler2D uLight1;
uniform sampler2D uLight2;
uniform sampler2D uLight3;
uniform sampler2D uLight4;
uniform sampler2D uLight5;
uniform sampler2D uLight6;

uniform float uLightK[7];
uniform float uLightMax[7];
uniform vec3 uLightTint[7];
uniform vec2 uLightCenter[7];
uniform vec3 uLightColor[7];

uniform vec2 uResolution;
uniform vec2 uImageSize;
uniform float uTime;
uniform int uViewMode; // 0: Cinema, 1: Depth, 2: Normal

uniform float uNightDim;
uniform float uFogAmount;
uniform float uWetAmount;
uniform float uBloomAmount;

uniform float uMoonEnabled;
uniform vec2 uMoonUv; // 0..1 screen UV of moon center (x left->right, y bottom->top)
uniform float uMoonSize; // angular radius in UV height units (e.g. 0.055)
uniform vec3 uMoonColor;
uniform float uMoonPower;

const float DEPTH_MIN = 0.3;
const float DEPTH_MAX = 100.0;
const float REINHARD_K = 0.97;
const float PI = 3.14159265;

vec3 srgbToLinear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow(max((c + 0.055) / 1.055, 0.0), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), c));
}

vec3 linearToSrgb(vec3 c) {
  vec3 cl = clamp(c, 0.0, 1.0);
  vec3 lo = cl * 12.92;
  vec3 hi = 1.055 * pow(max(cl, 0.0), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), cl));
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float noise2d(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * noise2d(p);
    p = p * 2.04 + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v;
}

float decodeDepthMeters(vec2 uv, out bool isSky) {
  vec3 enc = texture(uDepth, clamp(uv, 0.0, 1.0)).rgb;
  isSky = enc.b > 0.5;
  float q = (enc.r * 255.0 * 256.0 + enc.g * 255.0) / 65535.0;
  return DEPTH_MIN * exp(q * log(DEPTH_MAX / DEPTH_MIN));
}

vec2 getTanHalf() {
  float aspect = uImageSize.x / max(uImageSize.y, 1.0);
  float tanX = 0.514;
  return vec2(tanX, tanX / aspect);
}

vec3 uvToWorld(vec2 uv, float depth) {
  vec2 th = getTanHalf();
  return vec3((uv.x * 2.0 - 1.0) * th.x * depth, (uv.y * 2.0 - 1.0) * th.y * depth, -depth);
}

vec2 worldToUv(vec3 p) {
  vec2 th = getTanHalf();
  float d = max(-p.z, 0.001);
  return vec2((p.x / (d * th.x)) * 0.5 + 0.5, (p.y / (d * th.y)) * 0.5 + 0.5);
}

vec3 sampleNormal(vec2 uv) {
  vec3 raw = texture(uNormal, clamp(uv, 0.0, 1.0)).rgb * 2.0 - 1.0;
  vec3 n = vec3(-raw.r, raw.g, raw.b);
  float len = length(n);
  return len > 0.15 ? n / len : vec3(0.0, 0.0, 1.0);
}

vec3 sampleLightLayer(int i, vec2 uv) {
  vec3 s = vec3(0.0);
  if (i == 0) s = texture(uLight0, uv).rgb;
  else if (i == 1) s = texture(uLight1, uv).rgb;
  else if (i == 2) s = texture(uLight2, uv).rgb;
  else if (i == 3) s = texture(uLight3, uv).rgb;
  else if (i == 4) s = texture(uLight4, uv).rgb;
  else if (i == 5) s = texture(uLight5, uv).rgb;
  else s = texture(uLight6, uv).rgb;
  return srgbToLinear(s) * uLightMax[i];
}

// Exact Display Formula:
// Dimming (k <= 1) in linear space: D = max(P + sum(min(k - 1, 0) * L), 0)
// Brightening (k > 1) via invertible Reinhard (K=0.97) in HDR space
vec3 evaluateBaseLighting(vec2 uv, out vec3 surfaceAlbedoEst) {
  vec3 P = srgbToLinear(texture(uBase, uv).rgb);
  vec3 dimDelta = vec3(0.0);
  vec3 boostDelta = vec3(0.0);
  vec3 activeLights = vec3(0.0);
  vec3 allLightsSum = vec3(0.0);

  for (int i = 0; i < 7; i++) {
    vec3 L = sampleLightLayer(i, uv);
    allLightsSum += L;
    float k = uLightK[i];
    if (k < 1.0) {
      dimDelta += (k - 1.0) * L;
    } else if (k > 1.0) {
      boostDelta += (k - 1.0) * L * uLightTint[i];
    }
    if (k > 0.01) {
      activeLights += k * L * uLightTint[i];
    }
  }

  vec3 unlitSurface = max(P - allLightsSum * 0.72, P * 0.24);
  surfaceAlbedoEst = clamp(pow(max(unlitSurface, vec3(0.002)), vec3(0.75)) * 0.90 + vec3(0.055), vec3(0.04), vec3(0.86));

  vec3 D = max(P + dimDelta, vec3(0.0));
  vec3 darkBase = max(D - activeLights * 0.90, vec3(0.0));
  vec3 litPortion = D - darkBase;
  D = darkBase * uNightDim + litPortion;

  if (max(boostDelta.r, max(boostDelta.g, boostDelta.b)) > 0.0001) {
    vec3 H = D / max(vec3(1.0) - REINHARD_K * D, vec3(0.025));
    H += boostDelta;
    D = H / (vec3(1.0) + REINHARD_K * H);
  }

  return D;
}

float ggxSpecular(vec3 N, vec3 V, vec3 L, float roughness) {
  vec3 H = normalize(V + L);
  float NdotH = max(dot(N, H), 0.0);
  float NdotV = max(dot(N, V), 0.001);
  float NdotL = max(dot(N, L), 0.001);
  float a = roughness * roughness;
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / (PI * denom * denom + 1e-5);
  float k = (roughness + 1.0) * (roughness + 1.0) / 8.0;
  float Gv = NdotV / (NdotV * (1.0 - k) + k);
  float Gl = NdotL / (NdotL * (1.0 - k) + k);
  float F = 0.04 + 0.96 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  return (D * Gv * Gl * F) / (4.0 * NdotV * NdotL + 1e-4);
}

// 18-step depth-map directional shadow raymarch toward the Moon
float traceMoonShadow(vec3 worldPos, vec3 moonDir, float pixelNoise) {
  float maxReach = 14.0;
  float occ = 0.0;
  for (int i = 1; i <= 18; i++) {
    float t = (float(i) - 0.5 + pixelNoise * 0.55) / 18.0;
    float along = maxReach * (t * t);
    vec3 q = worldPos + moonDir * along;
    if (-q.z < 0.25) break;
    vec2 quv = worldToUv(q);
    if (quv.x < 0.0 || quv.x > 1.0 || quv.y < 0.0 || quv.y > 1.0) break;
    bool qSky;
    float surfDepth = decodeDepthMeters(quv, qSky);
    if (qSky) continue;
    float rayDepth = -q.z;
    float behind = rayDepth - surfDepth;
    float bias = 0.055 + 0.016 * surfDepth;
    float thickness = 0.35 + surfDepth * 0.14;
    if (behind > bias && behind < bias + thickness) {
      float fade = 1.0 - smoothstep(0.45, 0.85, (rayDepth - surfDepth) / max(rayDepth, 0.1));
      occ = max(occ, smoothstep(bias, bias * 2.1, behind) * fade);
      if (occ > 0.95) break;
    }
  }
  return 1.0 - occ * 0.85;
}

// Procedural photorealistic Full Moon: crisp visible lunar maria (never blown-out white),
// subtle thin atmospheric halo strictly outside the disc, and true depth occlusion behind Keelung Mountain.
vec3 renderMoonDiscAndCorona(vec2 uv, float depth, bool isSky) {
  if (uMoonEnabled < 0.5 || uMoonPower < 0.005) return vec3(0.0);
  float aspect = uImageSize.x / max(uImageSize.y, 1.0);
  vec2 delta = (uv - uMoonUv) * vec2(aspect, 1.0);
  float r = length(delta);
  float rad = max(uMoonSize, 0.014);

  // True sky is strictly >= 86m (Keelung Mountain peak is ~52-66m, so it 100% cleanly eclipses the Moon!)
  float skyFactor = smoothstep(82.0, 94.0, depth);

  // Drifting thin night clouds passing across the moon
  float cloudVeil = fbm(vec2(uv.x * 4.5 - uTime * 0.012, uv.y * 3.8 + 1.7));
  float cloudTrans = mix(0.72, 1.0, smoothstep(0.26, 0.72, cloudVeil));

  float discMask = 0.0;
  vec3 moonOut = vec3(0.0);

  // 1. Crisp lunar disc kept strictly below 0.75 linear so dark maria & craters stay sharp, never blown out!
  if (r < rad * 1.08 && skyFactor > 0.01) {
    vec2 local = delta / rad;
    float rNorm = length(local);
    discMask = 1.0 - smoothstep(0.955, 1.01, rNorm);
    if (discMask > 0.001) {
      float zSphere = sqrt(max(1.0 - rNorm * rNorm, 0.0));
      vec2 sphereUv = local * (1.0 / (0.68 + 0.32 * zSphere));
      // Distinct dark basalt lunar maria + bright cratered highlands
      float mariaBroad = fbm(sphereUv * 2.25 + vec2(3.1, 1.8));
      float mariaMask = smoothstep(0.44, 0.68, mariaBroad);
      float craters = fbm(sphereUv * 9.0 + vec2(11.2, 5.8));
      float micro = noise2d(sphereUv * 26.0 + vec2(4.1, 9.3));

      // Restrained photographic night-sky Moon: dark maria ~0.12 linear, soft silver highlands ~0.40 linear
      float albedo = mix(0.40, 0.12, mariaMask * 0.92);
      albedo *= (0.86 + 0.20 * craters + 0.05 * micro);
      float limb = mix(0.36, 1.0, pow(zSphere, 0.62));
      vec3 lunarTint = mix(uMoonColor, vec3(0.90, 0.91, 0.94), 0.45);
      vec3 mariaColor = lunarTint * vec3(0.68, 0.74, 0.85);
      vec3 surfaceCol = mix(lunarTint, mariaColor, mariaMask) * albedo * limb;

      // Keep disc luminance calm & natural even when scene moonlight intensity is raised
      float visPower = 0.66 + min(uMoonPower, 1.5) * 0.14;
      moonOut += surfaceCol * discMask * skyFactor * cloudTrans * visPower;
    }
  }

  // 2. Subtle atmospheric moon halo strictly OUTSIDE the disc + soft moving cloud glow across the night sky
  float outsideDisc = 1.0 - discMask;
  float edgeDist = max(r - rad, 0.0);
  float rimGlow = exp(-edgeDist / (rad * 0.70)) * 0.042 * skyFactor;
  float softHalo = exp(-edgeDist / (rad * 2.6)) * 0.015 * mix(0.16, 1.0, skyFactor);
  float cloudScatter = exp(-edgeDist / (rad * 8.5)) * 0.022 * skyFactor * (0.45 + 0.55 * cloudVeil);
  float mistVeil = exp(-edgeDist / (rad * 6.5)) * 0.008 * (0.3 + 0.7 * uFogAmount) * mix(0.15, 1.0, skyFactor);

  vec3 coronaColor = uMoonColor * (rimGlow + softHalo + cloudScatter + mistVeil) * outsideDisc;
  moonOut += coronaColor * cloudTrans * (0.45 + min(uMoonPower, 1.8) * 0.32);

  return moonOut;
}

void main() {
  float canvasAspect = uResolution.x / max(uResolution.y, 1.0);
  float imgAspect = uImageSize.x / max(uImageSize.y, 1.0);
  vec2 uv = vUv;
  if (canvasAspect > imgAspect) {
    float scale = canvasAspect / imgAspect;
    uv.x = (uv.x - 0.5) * scale + 0.5;
  } else {
    float scale = imgAspect / canvasAspect;
    uv.y = (uv.y - 0.5) * scale + 0.5;
  }
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    fragColor = vec4(0.014, 0.018, 0.026, 1.0);
    return;
  }

  bool isSky;
  float depth = decodeDepthMeters(uv, isSky);
  vec3 N = sampleNormal(uv);

  if (uViewMode == 1) {
    float dn = clamp((log(depth) - log(DEPTH_MIN)) / (log(DEPTH_MAX) - log(DEPTH_MIN)), 0.0, 1.0);
    vec3 pal = 0.5 + 0.5 * cos(6.28318 * (dn * 0.85 + vec3(0.0, 0.33, 0.67)));
    fragColor = vec4(isSky ? vec3(0.95) : pal, 1.0);
    return;
  }
  if (uViewMode == 2) {
    fragColor = vec4(texture(uNormal, uv).rgb, 1.0);
    return;
  }

  vec3 surfaceAlbedoEst;
  vec3 col = evaluateBaseLighting(uv, surfaceAlbedoEst);

  vec3 worldPos = uvToWorld(uv, isSky ? 95.0 : depth);
  vec3 viewDir = normalize(-worldPos);
  vec3 wetN = N;
  // Subtle glossy mask: ONLY genuinely flat, dark, upward-facing smooth surfaces (black slate roof & tiled eaves),
  // rejecting both green foliage AND bumpy/chaotic normal-variance leaves so bushes NEVER catch mirror roof specular!
  float greenRatio = surfaceAlbedoEst.g / max(max(surfaceAlbedoEst.r, surfaceAlbedoEst.b), 0.01);
  float isFoliage = smoothstep(1.03, 1.16, greenRatio);
  vec2 pxN = 2.5 / uImageSize;
  float nVar = length(N - sampleNormal(uv + vec2(pxN.x, 0.0)))
             + length(N - sampleNormal(uv - vec2(pxN.x, 0.0)))
             + length(N - sampleNormal(uv + vec2(0.0, pxN.y)))
             + length(N - sampleNormal(uv - vec2(0.0, pxN.y)));
  float isFlatSmooth = 1.0 - smoothstep(0.16, 0.45, nVar);
  float darkSmooth = 1.0 - smoothstep(0.16, 0.36, dot(surfaceAlbedoEst, vec3(0.2126, 0.7152, 0.0722)));
  float wetRoofMask = smoothstep(0.32, 0.72, N.y) * darkSmooth * isFlatSmooth * (1.0 - isFoliage) * (1.0 - smoothstep(16.0, 32.0, depth)) * uWetAmount;

  // Celestial Moon Direction: wide lateral azimuth sweep so moving the Moon visibly shifts light & shadows!
  float moonOrbitT = clamp((uMoonUv.x - 0.12) / 0.66, 0.0, 1.0);
  float moonAz = (moonOrbitT * 2.0 - 1.0) * 1.32; // -75 deg (far left) -> +75 deg (far right)
  float moonElev = smoothstep(0.45, 0.86, uMoonUv.y);
  // Side-raking directional light (low Z so left/right facets flip cleanly between lit & shadowed!)
  vec3 moonDir = normalize(vec3(
    sin(moonAz) * 1.25,
    0.20 + moonElev * 0.62,
    0.14
  ));
  // Shadow ray marches back toward the Moon in the sky (-Z) so buildings & ridges cast real moving shadows!
  vec3 shadowDir = normalize(vec3(
    sin(moonAz) * 1.15,
    0.26 + moonElev * 0.62,
    -0.34
  ));

  // Real-time 3D Moonlight relighting: visibly responds as the Moon glides across Jiufen's sky
  if (uMoonEnabled > 0.5 && uMoonPower > 0.005 && depth < 82.0) {
    float lightScale = (0.35 + 0.65 * smoothstep(0.42, 0.74, uMoonUv.y)) * uMoonPower;

    float NdotL = max(dot(wetN, moonDir), 0.0);
    float sideFacing = clamp(dot(normalize(vec2(wetN.x, wetN.y * 0.65 + 0.001)), normalize(vec2(moonDir.x, moonDir.y * 0.65))), 0.0, 1.0);
    float pixNoise = hash12(gl_FragCoord.xy + fract(uTime) * 37.0);
    float shadow = traceMoonShadow(worldPos, shadowDir, pixNoise);

    // Spatial beam falloff centered on the Moon's horizontal position so the pool of moonlight glides across the scene
    float dxMoon = uv.x - uMoonUv.x;
    float moonPool = 0.35 + 1.05 * exp(-dxMoon * dxMoon * 5.6);

    // Keep forested Keelung Mountain (depth > 22m) moody dark silhouette & keep bushes natural green (never chalky white!)
    float mountainDamp = mix(1.0, 0.24, smoothstep(20.0, 46.0, depth));
    float foliageGuard = (1.0 - isFoliage * 0.90) * mountainDamp;

    // Directional silver diffuse tinted by real surface albedo
    vec3 diff = surfaceAlbedoEst * pow(NdotL, 1.35) * 0.44 * foliageGuard * moonPool;

    // Raking lunar rim light tinted by surface albedo so dark leaves never turn snow-white
    float rimAngle = pow(sideFacing, 2.0) * pow(1.0 - max(dot(wetN, viewDir), 0.0), 2.2);
    vec3 rimLight = (surfaceAlbedoEst * 0.65 + vec3(0.06)) * rimAngle * 0.28 * foliageGuard * moonPool;

    // Gliding GGX specular & wet slate reflection ribbon tracking uMoonUv.x across dark roofs
    float roughness = mix(0.54, 0.11, wetRoofMask);
    float rawSpec = ggxSpecular(wetN, viewDir, moonDir, roughness);
    float spec = min(rawSpec, 1.6) * mix(0.02, 0.72, wetRoofMask) * moonPool;
    float wetRibbon = exp(-dxMoon * dxMoon * 26.0) * wetRoofMask * (0.15 + 0.26 * NdotL);

    col += uMoonColor * lightScale * shadow * (diff + rimLight + vec3(spec) * (0.35 + 0.65 * NdotL) + vec3(wetRibbon));
  }

  // Darken sky strictly behind the unobstructed part of the lunar disc (never over Keelung Mountain!)
  if (uMoonEnabled > 0.5 && uMoonPower > 0.005) {
    float aspectM = uImageSize.x / max(uImageSize.y, 1.0);
    float rM = length((uv - uMoonUv) * vec2(aspectM, 1.0));
    float skyF = smoothstep(82.0, 94.0, depth);
    float discCut = (1.0 - smoothstep(uMoonSize * 0.95, uMoonSize * 1.01, rM)) * skyF;
    col *= (1.0 - discCut * 0.92);
  }
  col += renderMoonDiscAndCorona(uv, depth, isSky);

  // Jiufen Mountain Mist catching soft silver moonlight & warm lantern glow
  if (uFogAmount > 0.01) {
    float fogFactor = isSky ? 0.22 : smoothstep(9.0, 48.0, depth);
    float mistDrift = fbm(vec2(uv.x * 3.4 - uTime * 0.020, uv.y * 2.6 + uTime * 0.007));
    float mistDensity = fogFactor * (0.30 + 0.70 * mistDrift) * uFogAmount * 0.28;
    vec3 mistColor = vec3(0.015, 0.028, 0.056) * (0.35 + 0.65 * uNightDim);
    for (int i = 0; i < 7; i++) {
      float k = uLightK[i];
      if (k < 0.02) continue;
      float d2 = dot(uv - uLightCenter[i], uv - uLightCenter[i]) + 0.09;
      mistColor += uLightColor[i] * k * (0.0045 / d2);
    }
    if (uMoonEnabled > 0.5) {
      float d2 = dot(uv - uMoonUv, uv - uMoonUv) + 0.06;
      mistColor += uMoonColor * uMoonPower * (0.022 / d2);
    }
    col = mix(col, mistColor, clamp(mistDensity, 0.0, 0.42));
  }

  // Thresholded multi-tap soft Bloom
  if (uBloomAmount > 0.01) {
    vec2 px = 1.0 / uImageSize;
    vec3 bloom = vec3(0.0);
    float radii[2] = float[2](3.0, 8.5);
    for (int rIdx = 0; rIdx < 2; rIdx++) {
      float rad = radii[rIdx];
      for (int a = 0; a < 6; a++) {
        float ang = float(a) * 1.0471975 + float(rIdx) * 0.52;
        vec2 off = vec2(cos(ang), sin(ang)) * rad * px;
        vec3 dummy;
        vec3 s = evaluateBaseLighting(clamp(uv + off, 0.0, 1.0), dummy);
        float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
        float knee = smoothstep(0.52, 1.20, lum);
        bloom += s * knee;
      }
    }
    col += (bloom / 12.0) * uBloomAmount * 0.45;
  }

  // Cinema film finishing: soft highlight rolloff + physical shot noise + subtle optical vignette
  vec3 over = max(col - vec3(0.84), vec3(0.0));
  col = min(col, vec3(0.84)) + over / (vec3(1.0) + over * 6.25);

  float n1 = hash12(gl_FragCoord.xy + fract(uTime * 13.37) * 100.0) - 0.5;
  float sig = sqrt(max(dot(col, vec3(0.333)), 0.001));
  col += (n1 * (0.008 * sig + 0.002));

  vec2 vc = uv * 2.0 - 1.0;
  float vig = 1.0 - dot(vc, vc) * 0.14;
  col *= clamp(vig, 0.74, 1.0);

  fragColor = vec4(linearToSrgb(max(col, vec3(0.0))), 1.0);
}
`;

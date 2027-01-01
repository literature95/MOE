// Siri 3D 玻璃体积悬浮球：移植自 E:/下载/Siri.html（WebGL2 球面等离子体 + 黑曜石玻璃边缘）
// 球面域扭曲丝带 + 白青热核 / 品红 / 金橙 / 冷蓝四向叠光 + RGB 色散折射 + 焦散环与镜面高光。
import { useEffect, useRef, useState } from 'react'

const VERT = `#version 300 es
  in vec2 aPos;
  out vec2 vUv;
  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`

const FRAG = `#version 300 es
  precision highp float;

  in vec2 vUv;
  out vec4 fragColor;

  uniform float uTime;
  uniform float uPulse;
  uniform vec2 uRes;

  mat2 rot2(float a) {
    float c = cos(a), s = sin(a);
    return mat2(c, -s, s, c);
  }

  // 3D 球面体积等离子体采样
  vec3 plasma(vec2 sp, float t) {
    float r2 = clamp(dot(sp, sp), 0.0, 0.999);
    float z = sqrt(max(0.0, 1.0 - r2));
    vec3 P = vec3(sp, z);

    float a1 = t * 0.52;
    P.xz = rot2(a1) * P.xz;

    float a2 = sin(t * 0.34) * 0.55;
    P.yz = rot2(a2) * P.yz;

    float a3 = cos(t * 0.27) * 0.42;
    P.xy = rot2(a3) * P.xy;

    vec3 W;
    W.x = sin(P.y * 2.6 + t * 1.15) + cos(P.z * 2.3 - t * 0.80);
    W.y = sin(P.z * 2.8 - t * 0.95) + cos(P.x * 2.4 + t * 1.30);
    W.z = sin(P.x * 2.5 + t * 0.85) + cos(P.y * 2.7 - t * 1.20);

    vec3 Q = P + 0.30 * W;

    float s1 = sin(Q.x * 2.9 + Q.y * 2.3 + Q.z * 1.4 + t * 1.55);
    float s2 = sin(Q.y * 3.1 - Q.z * 2.5 + Q.x * 1.2 - t * 1.25 + 1.7);
    float s3 = cos(Q.z * 3.0 + Q.x * 2.2 - Q.y * 1.8 + t * 1.15 + 2.9);
    float s4 = sin(Q.x * 2.1 - Q.y * 2.9 + Q.z * 2.4 - t * 0.95 + 4.1);

    float v1 = 0.5 + 0.5 * s1;
    float v2 = 0.5 + 0.5 * s2;
    float v3 = 0.5 + 0.5 * s3;
    float v4 = 0.5 + 0.5 * s4;

    float b1 = pow(v1, 2.1) * 0.62 + pow(v1, 7.0) * 1.25;
    float b2 = pow(v2, 2.1) * 0.62 + pow(v2, 7.0) * 1.25;
    float b3 = pow(v3, 2.1) * 0.62 + pow(v3, 7.0) * 1.25;
    float b4 = pow(v4, 2.0) * 0.52 + pow(v4, 6.0) * 0.95;

    float wCyan = smoothstep(-0.40, 0.85, -sp.x * 0.95 + sp.y * 0.35 + 0.35);
    float wMag  = smoothstep(-0.25, 0.90,  sp.x * 0.90 + sp.y * 0.45 + 0.15);
    float wOrg  = smoothstep(-0.25, 0.90,  sp.x * 0.75 - sp.y * 0.85 + 0.20);
    float wBlu  = smoothstep(-0.40, 0.85, -sp.x * 0.85 - sp.y * 0.65 + 0.30);

    vec3 cCyan = vec3(0.05, 0.92, 1.00);
    vec3 cMag  = vec3(1.00, 0.12, 0.58);
    vec3 cOrg  = vec3(1.00, 0.42, 0.05);
    vec3 cBlu  = vec3(0.10, 0.28, 1.00);
    vec3 cPur  = vec3(0.62, 0.15, 1.00);

    vec3 col = vec3(0.0);
    col += cCyan * b1 * (0.40 + 0.95 * wCyan);
    col += cMag  * b2 * (0.30 + 1.00 * wMag);
    col += cOrg  * b3 * (0.28 + 1.05 * wOrg);
    col += cBlu  * b4 * (0.28 + 0.90 * wBlu);
    col += cPur  * (b1 * 0.35 + b2 * 0.55) * (wBlu * 0.45 + wMag * 0.65);

    vec2 corePos = vec2(-0.16, 0.02);
    float dCore = length(sp - corePos);
    float hotCore = exp(-dCore * dCore * 7.2) * (0.85 + 0.45 * v1 + uPulse * 0.45);
    col += vec3(0.82, 0.98, 1.00) * hotCore * 1.55;
    col += vec3(1.00, 1.00, 1.00) * pow(max(0.0, 1.0 - dCore * 1.85), 4.0) * 1.15;

    float dOrg = length(sp - vec2(0.28, -0.34));
    col += vec3(1.00, 0.52, 0.10) * exp(-dOrg * dOrg * 5.0) * 0.72;

    float dMag = length(sp - vec2(0.30, 0.28));
    col += vec3(1.00, 0.16, 0.64) * exp(-dMag * dMag * 5.5) * 0.72;

    return col;
  }

  vec3 tonemap(vec3 x) {
    vec3 over = max(x - 0.72, 0.0);
    return clamp(x - over * 0.58, 0.0, 1.0);
  }

  void main() {
    vec2 uv = vUv * 2.0 - 1.0;
    float orbR = 0.86;
    float r = length(uv) / orbR;

    if (r > 1.03) {
      fragColor = vec4(0.0);
      return;
    }

    float t = uTime;

    float edgeF = pow(clamp(r, 0.0, 1.0), 2.4);
    float lens = 1.0 - 0.08 * edgeF;

    vec2 baseSp = uv / orbR;
    vec2 spR = baseSp * (lens * (1.0 + 0.036 * edgeF));
    vec2 spG = baseSp * (lens);
    vec2 spB = baseSp * (lens * (1.0 - 0.036 * edgeF));

    vec3 pR = plasma(clamp(spR, -0.995, 0.995), t);
    vec3 pG = plasma(clamp(spG, -0.995, 0.995), t);
    vec3 pB = plasma(clamp(spB, -0.995, 0.995), t);
    vec3 col = vec3(pR.r, pG.g, pB.b);

    float innerMask = 1.0 - smoothstep(0.74, 0.90, r);

    vec3 darkGlass = vec3(0.012, 0.015, 0.032);
    vec3 outCol = darkGlass + col * innerMask * 1.18;

    float darkBorder = smoothstep(0.78, 0.955, r);
    outCol *= (1.0 - 0.91 * darkBorder);

    float caustic = smoothstep(0.80, 0.915, r) * (1.0 - smoothstep(0.925, 0.985, r));
    vec3 edgeTint = mix(vec3(0.10, 0.86, 1.00), vec3(1.00, 0.22, 0.62),
                        smoothstep(-0.5, 0.75, baseSp.y));
    edgeTint = mix(edgeTint, vec3(1.00, 0.52, 0.10),
                   smoothstep(0.0, -0.85, baseSp.y));
    outCol += edgeTint * caustic * 0.46;

    vec2 sd = rot2(-0.55) * ((baseSp - vec2(-0.34, 0.42)) * vec2(1.15, 2.25));
    float spec1 = exp(-dot(sd, sd) * 15.0);
    outCol += vec3(0.90, 0.98, 1.00) * spec1 * 0.85;

    float glare = exp(-dot(baseSp - vec2(-0.16, 0.02),
                           baseSp - vec2(-0.16, 0.02)) * 8.5);
    outCol += vec3(0.92, 0.99, 1.00) * glare * (0.45 + uPulse * 0.35);

    float lowArc = smoothstep(0.032, 0.0, abs(r - 0.905))
                 * smoothstep(-0.15, 0.55, -baseSp.y + baseSp.x * 0.35);
    outCol += vec3(0.75, 0.95, 1.00) * lowArc * 0.52;

    float rimLine = smoothstep(0.955, 0.985, r) * (1.0 - smoothstep(0.985, 1.0, r));
    outCol += vec3(0.45, 0.65, 0.85) * rimLine * 0.42;

    outCol = tonemap(outCol);

    float alpha = 1.0 - smoothstep(0.975, 1.0, r);
    if (r > 0.995) {
      float halo = exp(-(r - 0.995) * 28.0) * 0.22;
      outCol += vec3(0.35, 0.65, 0.95) * halo;
    }

    fragColor = vec4(outCol * alpha, alpha);
  }
`

export default function SiriOrbCanvas({ size = 56 }: { size?: number }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'high-performance',
    })
    if (!gl) {
      setFailed(true)
      return
    }
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)
      if (!sh) throw new Error('shader create failed')
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh)
        gl.deleteShader(sh)
        throw new Error(log || 'shader compile failed')
      }
      return sh
    }
    let prog: WebGLProgram | null = null
    let buf: WebGLBuffer | null = null
    let raf = 0
    try {
      const vs = compile(gl.VERTEX_SHADER, VERT)
      const fs = compile(gl.FRAGMENT_SHADER, FRAG)
      prog = gl.createProgram()
      if (!prog) throw new Error('program create failed')
      gl.attachShader(prog, vs)
      gl.attachShader(prog, fs)
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link failed')
      gl.useProgram(prog)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      buf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW
      )
      const aPos = gl.getAttribLocation(prog, 'aPos')
      gl.enableVertexAttribArray(aPos)
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
      const uTime = gl.getUniformLocation(prog, 'uTime')
      const uPulse = gl.getUniformLocation(prog, 'uPulse')
      const uRes = gl.getUniformLocation(prog, 'uRes')
      const dpr = Math.min(window.devicePixelRatio || 1, 3)
      canvas.width = Math.round(size * dpr)
      canvas.height = Math.round(size * dpr)
      gl.viewport(0, 0, canvas.width, canvas.height)
      const start = performance.now()
      const render = (now: number) => {
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        gl.useProgram(prog)
        gl.uniform1f(uTime, (now - start) / 1000)
        gl.uniform1f(uPulse, 0)
        gl.uniform2f(uRes, canvas.width, canvas.height)
        gl.drawArrays(gl.TRIANGLES, 0, 6)
        raf = requestAnimationFrame(render)
      }
      raf = requestAnimationFrame(render)
    } catch (_e) {
      setFailed(true)
    }
    return () => {
      cancelAnimationFrame(raf)
      if (buf) gl.deleteBuffer(buf)
      if (prog) gl.deleteProgram(prog)
    }
  }, [size])

  if (failed) {
    return (
      <div
        style={{
          width: size,
          height: size,
          borderRadius: '50%',
          background:
            'radial-gradient(circle at 38% 48%, #e8fbff 0%, #0dd4ff 24%, #ff2294 52%, #ff6b0d 75%, #1a47ff 100%)',
        }}
      />
    )
  }
  return <canvas ref={ref} style={{ width: size, height: size, display: 'block', borderRadius: '50%' }} />
}

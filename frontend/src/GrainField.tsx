import { useEffect, useRef, useState } from "react";

/**
 * The light behind the page, as a slow liquid gradient: sun from the top
 * right, sage from below, folded by noise so the light moves like something
 * seen through thick glass. One small WebGL2 fragment shader, drawn at a
 * third of the screen's resolution (the gradient has no detail to lose) and
 * about 30 times a second. It stops while the tab is hidden, draws a single
 * frame for people who ask for less motion, and tells its parent when WebGL
 * is not there so the CSS glows can stand in.
 */
export function GrainField({ onUnavailable }: { onUnavailable: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const c = canvas.current;
    const gl = c?.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "low-power" });
    if (c == null || gl == null) {
      onUnavailable();
      return;
    }
    const program = link(gl);
    if (program === null) {
      onUnavailable();
      return;
    }
    gl.useProgram(program);
    const size = gl.getUniformLocation(program, "size");
    const time = gl.getUniformLocation(program, "time");
    const scale = 1 / 3;
    const resize = () => {
      c.width = Math.max(1, Math.round(window.innerWidth * scale));
      c.height = Math.max(1, Math.round(window.innerHeight * scale));
      gl.viewport(0, 0, c.width, c.height);
      gl.uniform2f(size, c.width, c.height);
    };
    resize();
    window.addEventListener("resize", resize);

    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const began = performance.now() - 40_000; // start mid-flow, not at the seed
    let frame = 0;
    let last = 0;
    const draw = (t: number) => {
      gl.uniform1f(time, (t - began) / 1000);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const loop = (t: number) => {
      frame = requestAnimationFrame(loop);
      if (t - last < 33) return;
      last = t;
      draw(t);
    };
    const start = () => {
      cancelAnimationFrame(frame);
      if (reduce) draw(performance.now());
      else frame = requestAnimationFrame(loop);
    };
    const onVisibility = () => (document.hidden ? cancelAnimationFrame(frame) : start());
    document.addEventListener("visibilitychange", onVisibility);
    start();
    setReady(true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVisibility);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  }, [onUnavailable]);

  return <canvas ref={canvas} className={`grain-field${ready ? " is-ready" : ""}`} aria-hidden="true" />;
}

const VERTEX = `#version 300 es
void main() {
  // One triangle that covers the screen.
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 size;
uniform float time;
out vec4 colour;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= 0.5; }
  return v;
}

void main() {
  vec2 uv = gl_FragCoord.xy / size;
  float aspect = size.x / size.y;
  vec2 p = vec2(uv.x * aspect, uv.y);
  float t = time * 0.035;

  // Fold the plane twice: the light bends like it does through poured glass.
  vec2 q = vec2(fbm(p * 1.3 + vec2(t, -t)), fbm(p * 1.3 + vec2(-t, t) + 5.2));
  vec2 w = p + (q - 0.5) * 0.75;
  vec2 r = vec2(fbm(w * 1.7 + t * 1.5), fbm(w * 1.7 - t * 1.2 + 9.1));
  w += (r - 0.5) * 0.25;

  vec3 page = vec3(0.953, 0.957, 0.945);
  vec3 sun = vec3(0.975, 0.835, 0.49);
  vec3 sage = vec3(0.64, 0.81, 0.72);

  float sunLight = smoothstep(0.95, 0.0, distance(w, vec2(aspect * 0.86, 1.02 + 0.06 * sin(t * 4.0))));
  float sageLight = smoothstep(0.9, 0.0, distance(w, vec2(aspect * 0.58 + 0.1 * sin(t * 3.0), -0.08)));
  vec3 c = page;
  c = mix(c, sun, sunLight * 0.8);
  c = mix(c, sage, sageLight * 0.7);

  // A faint sheen along the folds.
  float fold = fbm(w * 2.6 + t * 2.0);
  c += (smoothstep(0.52, 0.58, fold) - smoothstep(0.58, 0.66, fold)) * 0.03 * (sunLight + sageLight);

  colour = vec4(c, 1.0);
}`;

function link(gl: WebGL2RenderingContext): WebGLProgram | null {
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
  };
  const vertex = compile(gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT);
  if (vertex === null || fragment === null) return null;
  const program = gl.createProgram()!;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : null;
}

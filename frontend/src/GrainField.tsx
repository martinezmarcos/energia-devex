import { useEffect, useRef } from "react";
import { viewOf, type View } from "./routes";

const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = vec2(p.x, 1. - p.y);
  gl_Position = vec4(p * 2. - 1., 0., 1.);
}`;

const fragment = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 pixel;
uniform vec2 highlight, orbit;
uniform float exposure, focus;

float hash(vec2 v) {
  vec3 p = fract(v.xyx * vec3(.1031, .1030, .0973));
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

float noise(vec2 v) {
  vec2 i = floor(v), f = fract(v);
  f = f*f*(3.-2.*f);
  return mix(mix(hash(i), hash(i+vec2(1,0)), f.x),
             mix(hash(i+vec2(0,1)), hash(i+1.), f.x), f.y) - .5;
}

// Elliptical Gaussian in the coordinates of each fold.
float fold(vec2 p, vec2 radii, float tilt) {
  p = vec2(p.x - tilt*p.y, p.y + tilt*p.x) / radii;
  return exp(-dot(p,p)*focus);
}

void main() {
  vec2 p = uv + .085 * vec2(noise(uv*2.6 + orbit*.42),noise(uv*2.1 - orbit*.38));
  float l = mix(86.,42.,smoothstep(.25,1.08,uv.y));
  l += 26.*fold(p-vec2(.34,.47), vec2(.4,.24),.44);
  l += 134.*fold(p-highlight,vec2(.32,.165),.38);
  l -= 82.*fold(p-vec2(.68,.48)-orbit*.038,vec2(.225,.16),.46);
  l -= 49.*fold(p-vec2(.44,.84)+orbit.yx*.04,vec2(.23,.19),.6);
  l += 3.5*(hash(gl_FragCoord.xy)-.5);
  pixel = vec4((vec3(max(11.,l)) + vec3(0.,1.,2.+min(l*.066,5.))) * exposure / 255.,1.);
}`;

const lights: Record<View["kind"], [number, number]> = {
  list: [.81, .17], detail: [.65, .23], create: [.94, .32], treasuries: [.55, .12], sign: [.65, .23],
};

function mount(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
  const program = gl.createProgram();
  if (!program) return;
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(kind);
    if (!shader) {
      gl.deleteProgram(program);
      return;
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const highlight = uniform("highlight"), orbit = uniform("orbit");
  const exposure = uniform("exposure"), focus = uniform("focus");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let section = viewOf(location.hash).kind;
  let [x, y] = lights[section];
  let fromX = x, fromY = y;
  let elapsed = 0, start = 0, previous = 0, frame = 0;
  let opening = section === "list";
  let nextDraw = 0;
  let sheen: Element | null = null;

  function draw() {
    const t = reduce.matches ? 1 : Math.min(1, (elapsed - start) / (opening ? 1450 : 850));
    const glide = t * t * (3 - 2 * t);
    const [toX, toY] = lights[section];
    x = fromX + glide * (toX - fromX);
    y = fromY + glide * (toY - fromY);
    const angle = (elapsed % 10000) * Math.PI / 5000;
    const a = Math.cos(angle), b = Math.sin(angle);
    const hx = x + a * .036, hy = y + b * .032;
    gl.uniform2f(highlight, hx, hy);
    gl.uniform2f(orbit, a, b);
    gl.uniform1f(exposure, opening ? .36 + .64 * glide : 1 - .24 * Math.sin(Math.PI * t));
    gl.uniform1f(focus, .68 + .32 * glide);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (section !== "list") return;
    if (!sheen?.isConnected) sheen = document.querySelector(".hero-ring .reflection");
    sheen?.setAttribute("gradientTransform", `translate(${100 * (hx - .8)} ${100 * (hy - .17)})`);
  }

  function tick(now: number) {
    if (document.hidden || gl.isContextLost()) return;
    frame = requestAnimationFrame(tick);
    if (!previous) previous = now;
    const dt = now - previous;
    if (now < nextDraw) return;
    // Keep the fractional remainder even on 90/100/144 Hz displays.
    const interval = 1000 / 30;
    nextDraw = now + interval - (now - nextDraw) % interval;
    previous = now;
    elapsed += dt;
    draw();
  }

  function refresh() {
    cancelAnimationFrame(frame);
    previous = nextDraw = 0;
    if (document.hidden || gl.isContextLost()) return;
    const w = Math.ceil(innerWidth / 3), h = Math.ceil(innerHeight / 3);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
    draw();
    if (!reduce.matches) frame = requestAnimationFrame(tick);
  }

  function navigate() {
    const next = viewOf(location.hash).kind;
    if (next === section) return;
    section = next;
    fromX = x;
    fromY = y;
    start = elapsed;
    opening = false;
    refresh();
  }

  refresh();
  window.addEventListener("hashchange", navigate);
  window.addEventListener("resize", refresh);
  document.addEventListener("visibilitychange", refresh);
  reduce.addEventListener("change", refresh);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("hashchange", navigate);
    window.removeEventListener("resize", refresh);
    document.removeEventListener("visibilitychange", refresh);
    reduce.removeEventListener("change", refresh);
    gl.deleteProgram(program);
  };
}

export function GrainField() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const gl = canvas.getContext("webgl2", { antialias: false, depth: false });
    if (!gl) return;
    let dispose = mount(canvas, gl);
    const lost = (event: Event) => {
      event.preventDefault();
      dispose?.();
    };
    const restored = () => { dispose = mount(canvas, gl); };
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restored);
    return () => {
      dispose?.();
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
    };
  }, []);
  return <canvas ref={ref} aria-hidden="true" />;
}

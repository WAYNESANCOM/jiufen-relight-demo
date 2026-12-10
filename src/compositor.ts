/**
 * Full-bleed 1920x1080 Cinema Video Compositor:
 * Renders the 16:9 WebGL Jiufen Moonrise scene edge-to-edge PLUS:
 * 1. Sleek semi-transparent bottom lighting dock (leaves A-Mei Teahouse, Keelung Mountain, and Moon 100% unobstructed)
 * 2. Smooth scripted macOS-style mouse cursor with click ripples so viewers SEE every light toggle & moonrise trigger
 */

export interface OverlayLightState {
  id: string;
  label: string;
  colorCss: string;
  on: boolean;
  k: number;
}

export interface CursorOverlayState {
  visible: boolean;
  x: number;
  y: number;
  clicking: boolean;
  rippleProgress: number;
  rippleX: number;
  rippleY: number;
}

export interface CompositeFrameState {
  viewMode: number; // 0 cinema, 1 depth, 2 normal
  timeSec: number;
  clockText: string;
  lights: OverlayLightState[];
  moonEnabled: boolean;
  moonColorHex: string;
  fogAmount: number;
  showPanel: boolean;
  cursor: CursorOverlayState;
}

// Compact horizontal cinema dock along the very bottom foreground so the entire teahouse & sky remain unobstructed
export const DOCK_RECT = { x: 48, y: 944, w: 1824, h: 110, r: 18 };
const DOCK_PAD_X = 16;
const CHIP_GAP = 10;
const CHIP_COUNT = 8; // 7 independent lights + 1 Moon trigger
const CHIP_W = (DOCK_RECT.w - DOCK_PAD_X * 2 - CHIP_GAP * (CHIP_COUNT - 1)) / CHIP_COUNT;
const CHIP_H = 54;
const CHIP_Y = DOCK_RECT.y + 42;

function getChipX(slotIdx: number): number {
  return DOCK_RECT.x + DOCK_PAD_X + slotIdx * (CHIP_W + CHIP_GAP);
}

export function getLightToggleTarget(idx: number): { x: number; y: number } {
  const cx = getChipX(idx) + CHIP_W - 28;
  const cy = CHIP_Y + 20;
  return { x: cx / 1920, y: cy / 1080 };
}

export function getFeatureToggleTarget(_slot: 'moon'): { x: number; y: number } {
  const cx = getChipX(7) + CHIP_W / 2;
  const cy = CHIP_Y + CHIP_H / 2;
  return { x: cx / 1920, y: cy / 1080 };
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBottomDock(ctx: CanvasRenderingContext2D, state: CompositeFrameState) {
  const { x, y, w, h, r } = DOCK_RECT;
  ctx.save();

  roundRect(ctx, x, y, w, h, r);
  ctx.fillStyle = 'rgba(8, 11, 18, 0.78)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Top compact status bar inside dock
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f3f6fb';
  ctx.font = '700 15.5px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
  ctx.fillText('九份・阿妹茶樓', x + 18, y + 22);

  ctx.fillStyle = 'rgba(165, 178, 198, 0.78)';
  ctx.font = '500 11.5px ui-monospace, "SF Mono", Menlo, sans-serif';
  ctx.fillText('NIGHTFALL TO MOONRISE TIMELAPSE', x + 148, y + 22.5);

  if (state.clockText) {
    ctx.fillStyle = '#fbbf24';
    ctx.font = '700 15px ui-monospace, "SF Mono", Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(state.clockText, x + w / 2, y + 22.5);
  }

  ctx.fillStyle = 'rgba(251, 191, 36, 0.92)';
  ctx.font = '600 12.5px ui-monospace, "SF Mono", Menlo, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('mangagenai.com', x + w - 18, y + 22.5);
  ctx.textAlign = 'left';

  // 7 independent light chips
  state.lights.forEach((light, idx) => {
    const cx = getChipX(idx);
    roundRect(ctx, cx, CHIP_Y, CHIP_W, CHIP_H, 10);
    ctx.fillStyle = light.on ? 'rgba(255,255,255,0.09)' : 'rgba(255,255,255,0.03)';
    ctx.fill();
    ctx.strokeStyle = light.on ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx + 16, CHIP_Y + 20, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = light.on ? light.colorCss : 'rgba(120,130,145,0.42)';
    if (light.on) {
      ctx.shadowColor = light.colorCss;
      ctx.shadowBlur = 9;
    }
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.fillStyle = light.on ? '#f1f5f9' : 'rgba(155, 165, 180, 0.68)';
    ctx.font = '600 13.5px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(light.label, cx + 27, CHIP_Y + 20.5);

    const pillW = 38;
    const pillH = 20;
    const px = cx + CHIP_W - pillW - 10;
    const py = CHIP_Y + 10;
    roundRect(ctx, px, py, pillW, pillH, 10);
    ctx.fillStyle = light.on ? '#ffffff' : 'rgba(255,255,255,0.08)';
    ctx.fill();
    ctx.fillStyle = light.on ? '#0b0e14' : 'rgba(160,170,185,0.78)';
    ctx.font = '700 10.5px ui-monospace, "SF Mono", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(light.on ? 'ON' : 'OFF', px + pillW / 2, py + pillH / 2 + 0.5);
    ctx.textAlign = 'left';

    const barX = cx + 12;
    const barY = CHIP_Y + 40;
    const barW = CHIP_W - 24;
    roundRect(ctx, barX, barY, barW, 4, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    ctx.fill();
    const fillFrac = Math.min(1, Math.max(0, light.k / 1.2));
    if (fillFrac > 0.01) {
      roundRect(ctx, barX, barY, barW * fillFrac, 4, 2);
      ctx.fillStyle = light.colorCss;
      ctx.fill();
    }
  });

  // 8th chip: Full Moon status pill
  const mx = getChipX(7);
  roundRect(ctx, mx, CHIP_Y, CHIP_W, CHIP_H, 10);
  ctx.fillStyle = state.moonEnabled ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.06)';
  ctx.fill();
  ctx.strokeStyle = state.moonEnabled ? '#ffffff' : 'rgba(255,255,255,0.14)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = state.moonEnabled ? '#0a0d12' : '#d6deeb';
  ctx.font = '700 13.5px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
  ctx.fillText('山城滿月', mx + CHIP_W / 2, CHIP_Y + 20);

  ctx.fillStyle = state.moonEnabled ? 'rgba(15, 23, 42, 0.72)' : 'rgba(165, 178, 198, 0.72)';
  ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif';
  ctx.fillText(state.moonEnabled ? '基隆山軌道升起' : '等待入夜升起', mx + CHIP_W / 2, CHIP_Y + 39);
  ctx.textAlign = 'left';

  ctx.restore();
}

function drawCursor(ctx: CanvasRenderingContext2D, cursor: CursorOverlayState, w: number, h: number) {
  if (!cursor.visible) return;
  ctx.save();

  if (cursor.rippleProgress >= 0 && cursor.rippleProgress <= 1) {
    const rx = cursor.rippleX * w;
    const ry = cursor.rippleY * h;
    const p = cursor.rippleProgress;
    const radius = 8 + p * 34;
    ctx.beginPath();
    ctx.arc(rx, ry, radius, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(255, 255, 255, ${(1 - p) * 0.85})`;
    ctx.lineWidth = 2.5 * (1 - p * 0.5);
    ctx.stroke();
  }

  const cx = cursor.x * w;
  const cy = cursor.y * h;
  const scale = cursor.clicking ? 0.9 : 1.0;
  ctx.translate(cx, cy);
  ctx.scale(scale, scale);

  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 8;
  ctx.shadowOffsetY = 3;

  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 29);
  ctx.lineTo(7.5, 22.5);
  ctx.lineTo(13, 33.5);
  ctx.lineTo(17.5, 31.2);
  ctx.lineTo(12, 20.2);
  ctx.lineTo(21.5, 20.2);
  ctx.closePath();

  ctx.fillStyle = '#0b0e14';
  ctx.fill();
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = '#ffffff';
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.restore();
}

export function drawCompositeFrame(
  ctx: CanvasRenderingContext2D,
  glCanvas: HTMLCanvasElement,
  state: CompositeFrameState,
) {
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(glCanvas, 0, 0, w, h);
  if (state.showPanel) {
    drawBottomDock(ctx, state);
  }
  drawCursor(ctx, state.cursor, w, h);
}

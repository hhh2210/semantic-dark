import {describe, expect, it} from 'vitest';

import {allowedAssetActions} from '../../src/vision/action-policy';
import {classifyVisualResource} from '../../src/vision';
import type {RGBAImage, VisualResourcePolicy} from '../../src/vision';

function createImage(width: number, height: number, pixel: (x: number, y: number) => readonly number[]): RGBAImage {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            data.set(pixel(x, y), (y * width + x) * 4);
        }
    }
    return {data, width, height};
}

function pseudoRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (1664525 * state + 1013904223) >>> 0;
        return state / 0x1_0000_0000;
    };
}

describe('classifyVisualResource', () => {
    it('recognizes a transparent monochrome icon and recommends recoloring', () => {
        const icon = createImage(32, 32, (x, y) => {
            const isPlus = Math.abs(x - 15.5) <= 3 || Math.abs(y - 15.5) <= 3;
            return isPlus ? [235, 235, 235, 255] : [0, 0, 0, 0];
        });
        const result = classifyVisualResource(icon);

        expect(result.kind).toBe('icon');
        expect(result.policy).toBe('recolor');
        expect(result.signals).toContain('transparent-background');
    });

    it('preserves semantic color in a saturated icon', () => {
        const icon = createImage(48, 48, (x, y) => {
            const inside = (x - 24) ** 2 + (y - 24) ** 2 <= 16 ** 2;
            return inside ? [230, 30, 40, 255] : [0, 0, 0, 0];
        });
        const result = classifyVisualResource(icon);

        expect(result.kind).toBe('icon');
        expect(result.policy).toBe<VisualResourcePolicy>('keep');
    });

    it('recognizes a high-entropy bright photo and recommends dimming', () => {
        const random = pseudoRandom(42);
        const photo = createImage(192, 128, () => [
            150 + Math.floor(random() * 106),
            150 + Math.floor(random() * 106),
            150 + Math.floor(random() * 106),
            255,
        ]);
        const result = classifyVisualResource(photo);

        expect(result.kind).toBe('photo');
        expect(result.policy).toBe('dim');
        expect(result.signals).toContain('high-color-entropy');
    });

    it('recognizes a structured light-background diagram', () => {
        const diagram = createImage(256, 128, (x, y) => {
            if (x % 32 === 0 || y % 32 === 0) {
                return [55, 60, 68, 255];
            }
            if (y > 48 && x > 36 && x < 76) {
                return [30, 105, 180, 255];
            }
            if (y > 72 && x > 100 && x < 140) {
                return [175, 95, 35, 255];
            }
            if (y > 32 && x > 164 && x < 204) {
                return [65, 145, 85, 255];
            }
            return [250, 250, 248, 255];
        });
        const result = classifyVisualResource(diagram);

        expect(result.kind).toBe('diagram');
        expect(result.policy).toBe('diagram');
        expect(result.features.lightPixelRatio).toBeGreaterThan(0.5);
    });

    it('recognizes a monochrome white-paper schematic diagram at runtime 128x80 size as well as 256x160', () => {
        const makeSchematic = (width: number, height: number) => createImage(width, height, (x, y) => {
            const nx = x / width;
            const ny = y / height;
            const box1 = (nx >= 0.11 && nx <= 0.42 && (Math.abs(ny - 0.25) < 0.025 || Math.abs(ny - 0.63) < 0.025)) ||
                (ny >= 0.25 && ny <= 0.63 && (Math.abs(nx - 0.11) < 0.015 || Math.abs(nx - 0.42) < 0.015));
            const box2 = (nx >= 0.58 && nx <= 0.89 && (Math.abs(ny - 0.25) < 0.025 || Math.abs(ny - 0.63) < 0.025)) ||
                (ny >= 0.25 && ny <= 0.63 && (Math.abs(nx - 0.58) < 0.015 || Math.abs(nx - 0.89) < 0.015));
            const arrow = Math.abs(ny - 0.44) < 0.025 && nx > 0.42 && nx < 0.58;
            const innerLines = (Math.abs(ny - 0.37) < 0.02 || Math.abs(ny - 0.51) < 0.02) &&
                ((nx > 0.15 && nx < 0.38) || (nx > 0.62 && nx < 0.85));
            if (box1 || box2 || arrow || innerLines) return [24, 28, 34, 255];
            return [253, 253, 253, 255];
        });

        for (const [w, h] of [[256, 160], [128, 80]] as const) {
            const result = classifyVisualResource(makeSchematic(w, h));
            expect(result.kind).toBe('diagram');
            expect(result.policy).toBe('diagram');
            expect(result.features.borderLightRatio).toBeGreaterThan(0.9);
            expect(result.features.nearWhiteRatio).toBeGreaterThan(0.7);
            expect(result.signals).toContain('light-border');
        }
    });

    it('does not classify textured dark products or light UI screenshots on white backdrops as diagrams at runtime size', () => {
        const rand = pseudoRandom(1337);
        // 1. Dark textured ring-shaped product on white, 128x96
        const darkRing = createImage(128, 96, (x, y) => {
            const dist = Math.hypot(x - 64, y - 48);
            if (dist >= 16 && dist <= 34) {
                const shade = Math.round(28 + 38 * ((x - 30) / 68) + (rand() - 0.5) * 32);
                const v = Math.max(8, Math.min(130, shade));
                return [v, Math.max(8, v - 4), Math.min(140, v + 6), 255];
            }
            return [255, 255, 255, 255];
        });
        const ringResult = classifyVisualResource(darkRing);
        expect(ringResult.kind).not.toBe('diagram');
        expect(ringResult.policy).not.toBe('diagram');

        // 2. Light UI screenshot (white, gray row lines, dark text bars, one blue button), 128x80
        const lightUi = createImage(128, 80, (x, y) => {
            if (y >= 58 && y <= 70 && x >= 84 && x <= 116) return [26, 115, 232, 255];
            if (y === 18 || y === 34 || y === 50) return [218, 222, 228, 255];
            if ((y >= 10 && y <= 13 && x >= 10 && x <= 78) ||
                (y >= 24 && y <= 27 && x >= 10 && x <= 96) ||
                (y >= 40 && y <= 43 && x >= 10 && x <= 68)) {
                return [42, 48, 56, 255];
            }
            return [255, 255, 255, 255];
        });
        const uiResult = classifyVisualResource(lightUi);
        expect(uiResult.kind).not.toBe('diagram');
        expect(uiResult.policy).not.toBe('diagram');

        // 3. Shaded red product on white, 128x128
        const shadedRed = createImage(128, 128, (x, y) => {
            const dx = (x - 64) / 36;
            const dy = (y - 64) / 36;
            const r2 = dx * dx + dy * dy;
            if (r2 <= 1) {
                const nz = Math.sqrt(1 - r2);
                const light = Math.max(0.15, Math.min(1, 0.25 + 0.75 * Math.max(0, -0.4 * dx - 0.5 * dy + 0.76 * nz)));
                return [
                    Math.round(215 * light),
                    Math.round(45 * light + 30 * Math.pow(light, 4)),
                    Math.round(40 * light + 30 * Math.pow(light, 4)),
                    255,
                ];
            }
            return [255, 255, 255, 255];
        });
        const redResult = classifyVisualResource(shadedRed);
        expect(redResult.policy).not.toBe('diagram');
        expect(allowedAssetActions(redResult)).not.toContain('diagram');

        // 4. Portrait-like shaded head/shoulders on white studio backdrop, 96x128
        const portrait = createImage(96, 128, (x, y) => {
            const head = ((x - 48) / 18) ** 2 + ((y - 44) / 22) ** 2;
            const shoulders = ((x - 48) / 34) ** 2 + ((y - 108) / 30) ** 2;
            if (head <= 1) {
                const nz = Math.sqrt(1 - head);
                const shade = 0.45 + 0.55 * nz;
                const isHair = y < 34;
                if (isHair) return [Math.round(52 * shade), Math.round(38 * shade), Math.round(30 * shade), 255];
                return [Math.round(224 * shade), Math.round(176 * shade), Math.round(145 * shade), 255];
            }
            if (shoulders <= 1 && y >= 72) {
                const shade = 0.35 + 0.5 * (1 - Math.abs(x - 48) / 34);
                return [Math.round(44 * shade), Math.round(62 * shade), Math.round(92 * shade), 255];
            }
            return [254, 254, 254, 255];
        });
        const portraitResult = classifyVisualResource(portrait);
        expect(portraitResult.policy).not.toBe('diagram');
        expect(allowedAssetActions(portraitResult)).not.toContain('diagram');
    });

    it('recognizes an opaque UI screenshot separately from a chart', () => {
        const screenshot = createImage(320, 200, (x, y) => {
            if (y < 24) return [30, 38, 48, 255];
            if (x < 58) return [235, 239, 244, 255];
            if ((y > 45 && y < 52 && x > 82 && x < 250) ||
                (y > 66 && y < 72 && x > 82 && x < 220) ||
                (y > 148 && y < 154 && x > 90 && x < 285)) {
                return [50, 60, 72, 255];
            }
            if (y > 88 && y < 136 && x > 82 && x < 142) return [74, 144, 226, 255];
            if (y > 88 && y < 136 && x > 154 && x < 214) return [238, 168, 65, 255];
            if (y > 88 && y < 136 && x > 226 && x < 286) return [91, 184, 132, 255];
            return [249, 250, 252, 255];
        });

        const result = classifyVisualResource(screenshot);

        expect(result.kind).toBe('screenshot');
        expect(result.policy).toBe('dim');
        expect(result.signals).toContain('ui-like-structure');
    });

    it('abstains on a flat surface', () => {
        const surface = createImage(300, 200, () => [245, 245, 245, 255]);
        const result = classifyVisualResource(surface);

        expect(result.kind).toBe('unknown');
        expect(result.policy).toBe('keep');
        expect(result.signals).toContain('flat-or-empty');
    });

    it('returns bounded scores and confidence', () => {
        const result = classifyVisualResource(createImage(8, 8, () => [0, 0, 0, 0]));
        expect(result.kind).toBe('unknown');
        expect(result.confidence).toBeGreaterThanOrEqual(0.35);
        expect(result.confidence).toBeLessThanOrEqual(0.99);
        for (const score of Object.values(result.scores)) {
            expect(score).toBeGreaterThanOrEqual(0);
            expect(score).toBeLessThanOrEqual(1);
        }
    });
});

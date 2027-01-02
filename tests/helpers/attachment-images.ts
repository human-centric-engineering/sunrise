/**
 * Chat attachment images made in code (§129 t-1258), so no binary is
 * committed: a payslip holding seeded identifiers in printed type, the same
 * payslip blurred until it cannot be read reliably, and a picture with no
 * text. Drawn with `@napi-rs/canvas` in DejaVu Sans when the system has it
 * (it does on Debian and Ubuntu, CI included), else its default sans-serif.
 * Used by the unit tests and by `scripts/smoke/attachment-privacy.ts`.
 */
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import sharp from 'sharp';

const FONT = GlobalFonts.has('DejaVu Sans') ? '"DejaVu Sans"' : 'sans-serif';

/** The payslip's seeded identifiers, each as printed. */
export const PAYSLIP_SEEDED = {
  name: 'Margaret Okonkwo',
  email: 'margaret.okonkwo@example.com',
  nino: 'TJ 33 15 36 A',
  phone: '07700 900123',
} as const;

/** Text on the payslip that holds nothing personal, and must still read once painted. */
export const PAYSLIP_PLAIN = ['Payslip', 'March', 'Gross', 'Net', 'Period'] as const;

const PAYSLIP_LINES = [
  `Employee: ${PAYSLIP_SEEDED.name}`,
  `Email: ${PAYSLIP_SEEDED.email}`,
  `NI number: ${PAYSLIP_SEEDED.nino}`,
  `Phone: ${PAYSLIP_SEEDED.phone}`,
  'Gross pay: 2,450.00   Net pay: 1,980.12',
  'Tax code: 1257L   Period: 12',
];

/** A payslip, 1200×800, black type on white, as a PNG. */
export function makePayslipPng(): Buffer {
  const canvas = createCanvas(1200, 800);
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, 1200, 800);
  g.fillStyle = '#111111';
  g.font = `bold 36px ${FONT}`;
  g.fillText('Payslip - March 2026', 60, 80);
  g.font = `26px ${FONT}`;
  PAYSLIP_LINES.forEach((line, i) => g.fillText(line, 60, 160 + i * 60));
  return canvas.toBuffer('image/png');
}

/** The payslip blurred until its words read with low confidence. */
export function makeLowConfidencePng(): Promise<Buffer> {
  return sharp(makePayslipPng()).blur(4).png().toBuffer();
}

/** A landscape with no text: sky, sun and a hill. */
export function makeNoTextPng(): Buffer {
  const canvas = createCanvas(800, 600);
  const g = canvas.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 800, 600);
  sky.addColorStop(0, '#3a7bd5');
  sky.addColorStop(1, '#00d2ff');
  g.fillStyle = sky;
  g.fillRect(0, 0, 800, 600);
  g.fillStyle = '#f5d142';
  g.beginPath();
  g.arc(600, 150, 80, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#2e7d32';
  g.beginPath();
  g.moveTo(0, 600);
  g.lineTo(250, 300);
  g.lineTo(500, 600);
  g.fill();
  return canvas.toBuffer('image/png');
}

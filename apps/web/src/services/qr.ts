import QRCode from "qrcode";

/**
 * Generates a boolean QR module matrix using `qrcode` so PairDeviceModal
 * renders a real scannable SVG with the exact Tactile Swiss Utility styling.
 */
export function buildQrMatrix(text: string): boolean[][] {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const matrix: boolean[][] = [];
  for (let y = 0; y < size; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < size; x++) {
      row.push(Boolean(data[y * size + x]));
    }
    matrix.push(row);
  }
  return matrix;
}

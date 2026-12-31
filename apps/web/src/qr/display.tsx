import type { QrMatrix } from '../../../../packages/qr/index.ts';

const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const MAX_QR_SIZE = 177;

function readOwnData(target: object, key: PropertyKey): unknown {
  try {
    const desc = objectGetOwnPropertyDescriptor(target, key);
    return desc && objectHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

/** Matrix integers become SVG geometry through React attributes; imported XML/HTML is never interpreted. */
export function QrSymbol({ matrix, label }: { readonly matrix: QrMatrix; readonly label: string }) {
  if (!matrix || typeof matrix !== 'object' || typeof label !== 'string') return null;
  const rawSize = readOwnData(matrix, 'size');
  const rawRows = readOwnData(matrix, 'rows');
  if (
    typeof rawSize !== 'number' ||
    !numberIsSafeInteger(rawSize) ||
    rawSize <= 0 ||
    rawSize > MAX_QR_SIZE ||
    !arrayIsArray(rawRows) ||
    rawRows.length !== rawSize
  ) {
    return null;
  }
  const quiet = 4, size = rawSize + quiet * 2;
  let pathData = '';
  for (let y = 0; y < rawSize; y++) {
    const row = readOwnData(rawRows, y);
    if (typeof row !== 'string' || row.length !== rawSize) return null;
    for (let x = 0; x < rawSize;) {
      const ch = row[x];
      if (ch === '0') { x++; continue; }
      if (ch !== '1') return null;
      const start = x;
      while (x < rawSize && row[x] === '1') x++;
      pathData += `M${start + quiet} ${y + quiet}h${x - start}v1h-${x - start}z`;
    }
  }
  return <svg className="qr-symbol" role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} xmlns="http://www.w3.org/2000/svg">
    <rect x={0} y={0} width={size} height={size} fill="#ffffff" />
    <path d={pathData} fill="#000000" />
  </svg>;
}

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

export function useQrCode(text: string | null): string | null {
  const [image, setImage] = useState<{ text: string; src: string } | null>(null);
  useEffect(() => {
    if (!text) return;
    let cancelled = false;
    const show = (src: string | null): void => {
      if (!cancelled) setImage(src ? { text, src } : null);
    };
    QRCode.toDataURL(text, {
      errorCorrectionLevel: 'M',
      // Exact 4-module quiet zone around all four edges for reliable scanning.
      margin: 4,
      width: 480,
      color: { dark: '#0f1720', light: '#f6f7f4' },
    }).then(show, () => show(null));
    return () => {
      cancelled = true;
    };
  }, [text]);
  return image?.text === text ? image.src : null;
}

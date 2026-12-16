import { useEffect, useState } from 'react';
import { readSkin, subscribeSkin } from '@xln/frontend/lib/wallet-shells/skin';
import { useTour } from '../../tour/progress';

export function useWalletSkin() {
  const touring = useTour(s => s.active);
  const [skin, setSkin] = useState(readSkin);
  useEffect(() => subscribeSkin(setSkin), []);
  // The guide targets the original controls. Keep tracking the preference while it runs.
  return touring ? null : skin;
}

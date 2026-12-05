import type { MascotMood } from '../tour/mascot';

/** Perched pixel-art mini-mascot and expressive speech bubble inspired by CoinMarketCat. */
export function TourMascot({ mood, bubble }: { mood: MascotMood; bubble: string }) {
  return (
    <div className="tour-mascot-stage" data-mood={mood}>
      <div className="tour-mascot-cat" aria-hidden="true">
        <svg viewBox="0 0 18 17" width="44" height="42" shapeRendering="crispEdges">
          {/* Dark silhouette outline */}
          <rect x="3" y="1" width="3" height="1" fill="#181224" />
          <rect x="12" y="1" width="3" height="1" fill="#181224" />
          <rect x="2" y="2" width="1" height="8" fill="#181224" />
          <rect x="6" y="2" width="1" height="2" fill="#181224" />
          <rect x="11" y="2" width="1" height="2" fill="#181224" />
          <rect x="15" y="2" width="1" height="8" fill="#181224" />
          <rect x="7" y="3" width="4" height="1" fill="#181224" />
          <rect x="3" y="10" width="12" height="1" fill="#181224" />

          {/* Ears & head fur */}
          <rect x="3" y="2" width="3" height="3" fill="#f59e0b" />
          <rect x="12" y="2" width="3" height="3" fill="#f59e0b" />
          <rect x="4" y="3" width="1" height="1" fill="#fda4af" />
          <rect x="13" y="3" width="1" height="1" fill="#fda4af" />
          <rect x="3" y="4" width="12" height="6" fill="#fb923c" />
          <rect x="4" y="4" width="10" height="2" fill="#fbbf24" />
          <rect x="7" y="4" width="1" height="2" fill="#f59e0b" />
          <rect x="10" y="4" width="1" height="2" fill="#f59e0b" />

          {/* Cream muzzle & cheeks */}
          <rect x="5" y="7" width="8" height="3" fill="#fef3c7" />
          <rect x="3" y="8" width="1" height="1" fill="#fdba74" />
          <rect x="14" y="8" width="1" height="1" fill="#fdba74" />

          {/* Expressive eyes by mood */}
          {mood === 'celebrate' ? (
            <>
              <rect x="5" y="6" width="2" height="1" fill="#181224" />
              <rect x="11" y="6" width="2" height="1" fill="#181224" />
              <rect x="4" y="7" width="1" height="1" fill="#fda4af" />
              <rect x="13" y="7" width="1" height="1" fill="#fda4af" />
            </>
          ) : mood === 'caution' ? (
            <>
              <rect x="5" y="6" width="2" height="2" fill="#181224" />
              <rect x="11" y="6" width="2" height="2" fill="#181224" />
              <rect x="5" y="5" width="2" height="1" fill="#9a3412" />
              <rect x="11" y="5" width="2" height="1" fill="#9a3412" />
            </>
          ) : (
            <>
              <rect x="5" y="6" width="2" height="2" fill="#181224" />
              <rect x="11" y="6" width="2" height="2" fill="#181224" />
              <rect x="5" y="6" width="1" height="1" fill="#ffffff" />
              <rect x="11" y="6" width="1" height="1" fill="#ffffff" />
            </>
          )}

          {/* Nose */}
          <rect x="8" y="8" width="2" height="1" fill="#fb7185" />

          {/* Royal indigo cloak + emerald XLN clasp */}
          <rect x="3" y="11" width="12" height="4" fill="#4c1d95" />
          <rect x="4" y="11" width="10" height="3" fill="#6d28d9" />
          <rect x="2" y="12" width="1" height="3" fill="#181224" />
          <rect x="15" y="12" width="1" height="3" fill="#181224" />
          <rect x="8" y="11" width="2" height="2" fill="#34d399" />
          <rect x="8" y="11" width="1" height="1" fill="#a7f3d0" />

          {/* Perched paws resting on card edge */}
          <rect x="4" y="14" width="3" height="2" fill="#fbbf24" />
          <rect x="11" y="14" width="3" height="2" fill="#fbbf24" />
          <rect x="4" y="16" width="3" height="1" fill="#181224" />
          <rect x="11" y="16" width="3" height="1" fill="#181224" />
        </svg>
      </div>
      <div className="tour-bubble" data-testid="tour-mascot-bubble">
        {bubble}
      </div>
    </div>
  );
}

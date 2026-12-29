// Pure decoration. Pointer events pass through the illustration to the editor.
export function TransferSheet() {
  return (
    <svg className="transfer-sheet" aria-hidden="true" viewBox="-320 -140 640 280" fill="none">
      <defs>
        <linearGradient id="foil" x1="0%" y1="0%" x2="90%" y2="100%">
          <stop stopColor="var(--foil-blue)" stopOpacity=".48" />
          <stop offset=".56" stopColor="currentColor" stopOpacity=".08" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".5" />
        </linearGradient>
        <linearGradient id="trace">
          <stop stopColor="var(--foil-blue)" stopOpacity="0" />
          <stop offset=".38" stopColor="var(--foil-blue)" />
          <stop offset=".62" stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
        <path
          id="layer"
          d="M-89 4 Q-96 0 -89 -4 L-6 -48 Q0 -51 6 -48 L89 -4 Q96 0 89 4 L6 48 Q0 51 -6 48Z"
        />
      </defs>
      <g stroke="url(#trace)" opacity=".58">
        <path d="M-312 -24H-194Q-186 -24 -180 -18L-154 8Q-148 14 -140 14H-86M82 -14H144Q152 -14 158 -20L183 -45Q189 -51 197 -51H310" />
        <path d="M-308 14H-198L-164 48H-86M91 12H182L220 50H308" />
        <path d="M-264 -56H-166L-128 -18H-88M92 1H164L206 -41H270" strokeDasharray="3 6" />
      </g>
      {[-1, 1].map((side) => (
        <g
          key={side}
          transform={`scale(${side})`}
          fill={side === 1 ? "currentColor" : "var(--foil-blue)"}
        >
          <path d="M120 -17h6v6h-6zM215 46h8v8h-8zM242 12h4v4h-4zM162 -66h5v5h-5zM95 75h5v5h-5z" />
          <path d="M129 58h12m-6 -6v12M212 -16h10m-5 -5v10" stroke="currentColor" />
        </g>
      ))}
      <g fill="url(#foil)" strokeWidth="1.6">
        <use href="#layer" y="45" stroke="var(--foil-blue)" opacity=".65" />
        <use href="#layer" y="17" stroke="var(--foil-blue)" />
        <use href="#layer" y="-11" stroke="currentColor" />
      </g>
      <g className="fold" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.8">
        <path
          d="M-89 -41Q-96 -45 -89 -49L-6 -93Q0 -96 6 -93L60 -64V-26L6 3Q0 6 -6 3Z"
          fill="var(--color-surface)"
        />
        <path
          d="M-89 -41Q-96 -45 -89 -49L-6 -93Q0 -96 6 -93L60 -64V-26L6 3Q0 6 -6 3Z"
          fill="url(#foil)"
        />
        <path d="M60 -64L24 -45L60 -26Z" fill="currentColor" fillOpacity=".45" />
        <path
          d="M-52 -46L-8 -69M-37 -38L-6 -54M-22 -30L-2 -40"
          strokeWidth="4"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}

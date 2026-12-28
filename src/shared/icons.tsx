/** 内联线性图标（stroke=currentColor，24x24 viewBox，对齐微信桌面版截图工具条造型），避免引入图标库。 */
import type { CSSProperties, ReactNode } from "react";

function Svg({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const IconRect = () => (
  <Svg>
    <rect x="4.5" y="4.5" width="15" height="15" rx="1.2" />
  </Svg>
);

export const IconPolygon = () => (
  <Svg>
    <polygon points="12,3.5 20.1,9.3 17,18.7 7,18.7 3.9,9.3" />
  </Svg>
);

export const IconEllipse = () => (
  <Svg>
    <circle cx="12" cy="12" r="8" />
  </Svg>
);

export const IconEmoji = () => (
  <Svg>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M8.2 13.4c.9 1.5 2.2 2.3 3.8 2.3s2.9-.8 3.8-2.3" />
    <circle cx="9" cy="9.6" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="15" cy="9.6" r="0.95" fill="currentColor" stroke="none" />
  </Svg>
);

export const IconArrow = () => (
  <Svg>
    <path d="M6.5 17.5L18 6" />
    <path d="M8.5 6H18v9.5" />
  </Svg>
);

export const IconPen = () => (
  <Svg>
    <path d="M4.5 19.5l.9-3.4L16.9 4.6a1.6 1.6 0 012.3 0l.2.2a1.6 1.6 0 010 2.3L7.9 18.6l-3.4.9z" />
    <path d="M14.8 6.7l2.5 2.5" />
  </Svg>
);

export const IconMosaic = () => (
  <Svg>
    <rect x="3.8" y="3.8" width="16.4" height="16.4" rx="2" />
    {[7, 10.9, 14.8].map((y) =>
      [7, 10.9, 14.8].map((x) => (
        <rect key={`${x}-${y}`} x={x - 0.95} y={y - 0.95} width="1.9" height="1.9" fill="currentColor" stroke="none" />
      )),
    )}
  </Svg>
);

export const IconText = () => (
  <Svg>
    <rect x="4" y="4" width="16" height="16" rx="1.5" />
    <path d="M8.3 8.4h7.4" />
    <path d="M12 8.4v7.8" />
  </Svg>
);

export const IconTranslate = () => (
  <Svg>
    <path d="M10.5 9.5H5.2A1.7 1.7 0 003.5 11.2v7.6a1.7 1.7 0 001.7 1.7h7.6a1.7 1.7 0 001.7-1.7v-3.3" />
    <path d="M13.5 14.5h5.3a1.7 1.7 0 001.7-1.7V5.2a1.7 1.7 0 00-1.7-1.7h-7.6a1.7 1.7 0 00-1.7 1.7v7.6a1.7 1.7 0 001.7 1.7h1.2" />
    <path d="M11.6 11.5l1.8-4.3 1.8 4.3" />
    <path d="M12.1 10.3h2.6" />
    <path d="M5.5 15.5h5.2" />
  </Svg>
);

export const IconOcr = () => (
  <Svg>
    <path d="M3.8 7.5V5.2A1.4 1.4 0 015.2 3.8h2.3" />
    <path d="M16.5 3.8h2.3a1.4 1.4 0 011.4 1.4v2.3" />
    <path d="M20.2 16.5v2.3a1.4 1.4 0 01-1.4 1.4h-2.3" />
    <path d="M7.5 20.2H5.2a1.4 1.4 0 01-1.4-1.4v-2.3" />
    <path d="M12 6.6v1.2" />
    <path d="M8.4 8.8h7.2" />
    <path d="M9.3 10.4c.6 2 2.1 3.4 5.2 4.6" />
    <path d="M14.7 10.4c-.6 2-2.1 3.4-5.4 4.6" />
  </Svg>
);

export const IconScroll = () => (
  <Svg>
    <path d="M5.2 5v3.2M5.2 10.4v3.2M5.2 15.8V19" />
    <path d="M18.8 5v3.2M18.8 10.4v3.2M18.8 15.8V19" />
    <path d="M12 5.5v13" />
    <path d="M9.2 8.2L12 5.4l2.8 2.8" />
    <path d="M9.2 15.8l2.8 2.8 2.8-2.8" />
  </Svg>
);

export const IconUndo = () => (
  <Svg>
    <path d="M7.8 6.8L4.5 10.1l3.3 3.3" />
    <path d="M4.5 10.1h9.3a4.7 4.7 0 014.7 4.7v0a4.7 4.7 0 01-4.7 4.7H8" />
  </Svg>
);

export const IconSave = () => (
  <Svg>
    <path d="M12 3.8v10.8" />
    <path d="M7.6 10.4l4.4 4.4 4.4-4.4" />
    <path d="M4.5 15.2v3.3a1.5 1.5 0 001.5 1.5h12a1.5 1.5 0 001.5-1.5v-3.3" />
  </Svg>
);

export const IconPin = () => (
  <Svg>
    <path d="M8 4.5h8" />
    <path d="M9.3 4.5l-.7 5.2L6.5 14h11l-2.1-4.3-.7-5.2" />
    <path d="M12 14v5.8" />
  </Svg>
);

export const IconClose = () => (
  <Svg>
    <path d="M6 6l12 12" />
    <path d="M18 6L6 18" />
  </Svg>
);

export const IconMinimize = () => (
  <Svg>
    <path d="M5 12h14" />
  </Svg>
);

export const IconCheck = () => (
  <Svg>
    <path d="M4.8 12.4l4.6 4.6L19.2 7.2" />
  </Svg>
);

export const IconSettings = () => (
  <Svg>
    <circle cx="12" cy="12" r="3" />
    <path d="M19 12a7 7 0 00-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 00-2-1.2L14.2 3h-4l-.4 2.6a7 7 0 00-2 1.2l-2.3-.9-2 3.4 2 1.5A7 7 0 005.4 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-.9a7 7 0 002 1.2l.4 2.6h4l.4-2.6a7 7 0 002-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z" />
  </Svg>
);

export const IconCamera = () => (
  <Svg>
    <path d="M4 8.5A1.5 1.5 0 015.5 7h2L9 5h6l1.5 2h2A1.5 1.5 0 0120 8.5v9A1.5 1.5 0 0118.5 19h-13A1.5 1.5 0 014 17.5v-9z" />
    <circle cx="12" cy="13" r="3.4" />
  </Svg>
);

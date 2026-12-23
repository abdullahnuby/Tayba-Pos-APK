'use client'

// Product image with a clean generic fallback: a real saved photo always
// wins; until the shop adds one, the product shows a generic category
// photo (or a neutral illustration for kinds without one) with an honest
// «صورة توضيحية» badge, so customers are never misled into thinking it
// is the real item.

import { useId, useState } from 'react'
import {
  genericPhotoPath, genericProductImage, hasRealImage,
  type GenericImageKind, type GenericImagePalette,
} from '@/lib/product-images'
import { cn } from '@/lib/utils'

export interface ProductImageProduct {
  name: string
  category?: string | null
  image?: string | null
}

function Garment({ kind, p }: { kind: GenericImageKind; p: GenericImagePalette }) {
  const ink = { stroke: p.ink, strokeOpacity: 0.22, strokeWidth: 3, strokeLinejoin: 'round' as const, strokeLinecap: 'round' as const }
  switch (kind) {
    case 'pajamas':
      return (
        <g {...ink}>
          <path d="M158 78 L182 64 Q200 76 218 64 L242 78 L258 108 L234 118 L234 152 L166 152 L166 118 L142 108 Z" fill={p.main} />
          <path d="M166 160 L234 160 L240 238 L212 238 L200 186 L188 238 L160 238 Z" fill={p.soft} />
          <line x1="166" y1="172" x2="234" y2="172" stroke={p.ink} strokeOpacity="0.25" />
          <circle cx="200" cy="96" r="3.5" fill="#fff" stroke="none" />
          <circle cx="200" cy="114" r="3.5" fill="#fff" stroke="none" />
          <circle cx="200" cy="132" r="3.5" fill="#fff" stroke="none" />
          <path d="M182 64 Q200 76 218 64" fill="none" stroke="#fff" strokeOpacity="0.7" strokeWidth="4" />
        </g>
      )
    case 'dress':
      return (
        <g {...ink}>
          <path d="M178 62 Q200 74 222 62 L240 84 L252 150 L238 154 L246 242 Q200 254 154 242 L162 154 L148 150 L160 84 Z" fill={p.main} />
          <path d="M164 140 L236 140 L238 156 L162 156 Z" fill={p.accent} />
          <circle cx="200" cy="148" r="6" fill="#fff" />
          <path d="M178 62 Q200 74 222 62" fill="none" stroke="#fff" strokeOpacity="0.7" strokeWidth="4" />
          <path d="M176 210 Q200 220 224 210" fill="none" stroke="#fff" strokeOpacity="0.45" strokeWidth="4" />
        </g>
      )
    case 'basics':
      return (
        <g {...ink}>
          <rect x="138" y="196" width="124" height="42" rx="14" fill={p.soft} />
          <rect x="146" y="158" width="108" height="42" rx="14" fill="#ffffff" />
          <rect x="154" y="120" width="92" height="42" rx="14" fill={p.main} />
          <line x1="154" y1="141" x2="246" y2="141" stroke="#fff" strokeOpacity="0.55" strokeWidth="4" />
          <line x1="146" y1="179" x2="254" y2="179" stroke={p.soft} strokeWidth="4" />
          <path d="M200 196 c-6-9-22-4-22 6 0 9 12 14 22 22 10-8 22-13 22-22 0-10-16-15-22-6Z" fill={p.accent} transform="translate(0 -8) scale(0.72) translate(78 62)" />
        </g>
      )
    case 'socks':
      return (
        <g {...ink}>
          <path d="M158 66 L196 66 L196 150 Q196 166 210 178 Q232 196 224 220 Q216 242 188 238 Q158 234 158 200 Z" fill={p.main} transform="rotate(-7 190 150)" />
          <path d="M206 66 L244 66 L244 150 Q244 166 258 178 Q280 196 272 220 Q264 242 236 238 Q206 234 206 200 Z" fill={p.soft} transform="rotate(7 240 150)" />
          <line x1="156" y1="88" x2="198" y2="88" stroke="#fff" strokeOpacity="0.7" strokeWidth="6" transform="rotate(-7 190 150)" />
          <line x1="204" y1="88" x2="246" y2="88" stroke="#fff" strokeOpacity="0.7" strokeWidth="6" transform="rotate(7 240 150)" />
        </g>
      )
    case 'accessory':
      return (
        <g {...ink}>
          <path d="M172 118 Q172 72 200 72 Q228 72 228 118" fill="none" stroke={p.ink} strokeOpacity="0.45" strokeWidth="7" />
          <path d="M142 118 L258 118 L246 240 Q200 250 154 240 Z" fill={p.main} />
          <path d="M142 118 L258 118 L254 156 L146 156 Z" fill={p.soft} />
          <circle cx="200" cy="188" r="17" fill={p.accent} />
          <circle cx="200" cy="188" r="7" fill="#fff" stroke="none" />
        </g>
      )
    case 'kids':
      return (
        <g {...ink}>
          <path d="M152 92 L180 74 Q200 88 220 74 L248 92 L268 126 L238 138 L238 222 L162 222 L162 138 L132 126 Z" fill={p.main} />
          <path d="M200 128 l8.5 17.5 19.3 2.8 -14 13.6 3.3 19.2 -17.1 -9 -17.1 9 3.3 -19.2 -14 -13.6 19.3 -2.8 Z" fill={p.sun} />
          <path d="M162 204 L238 204" stroke="#fff" strokeOpacity="0.6" strokeWidth="6" />
        </g>
      )
    case 'baby':
      return (
        <g {...ink}>
          <path d="M164 72 Q200 90 236 72 L256 100 L232 116 L232 178 Q232 204 214 216 Q200 224 186 216 Q168 204 168 178 L168 116 L144 100 Z" fill={p.soft} />
          <path d="M168 190 Q200 206 232 190" fill="none" stroke="#fff" strokeWidth="6" />
          <circle cx="188" cy="204" r="4" fill={p.main} stroke="none" />
          <circle cx="212" cy="204" r="4" fill={p.main} stroke="none" />
          <path d="M200 118 c-5-8-19-3-19 5 0 8 10 12 19 19 9-7 19-11 19-19 0-8-14-13-19-5Z" fill={p.accent} />
        </g>
      )
    case 'tshirt':
      return (
        <g {...ink}>
          <path d="M150 90 L180 72 Q200 86 220 72 L250 90 L274 130 L240 144 L240 228 L160 228 L160 144 L126 130 Z" fill={p.main} />
          <path d="M160 168 L240 168" stroke={p.accent} strokeWidth="10" />
          <path d="M180 72 Q200 86 220 72" fill="none" stroke="#fff" strokeOpacity="0.7" strokeWidth="5" />
        </g>
      )
    case 'pants':
      return (
        <g {...ink}>
          <path d="M156 70 L244 70 L252 240 L214 240 L200 140 L186 240 L148 240 Z" fill={p.main} />
          <rect x="156" y="70" width="88" height="22" fill={p.soft} />
          <line x1="200" y1="92" x2="200" y2="140" stroke={p.ink} strokeOpacity="0.3" />
          <path d="M164 104 Q178 116 190 108 M236 104 Q222 116 210 108" fill="none" stroke="#fff" strokeOpacity="0.6" strokeWidth="4" />
        </g>
      )
    case 'bedding':
      return (
        <g {...ink}>
          <path d="M118 96 Q118 66 148 66 L252 66 Q282 66 282 96 L282 168 L118 168 Z" fill={p.soft} />
          <rect x="136" y="118" width="56" height="34" rx="12" fill="#ffffff" />
          <rect x="208" y="118" width="56" height="34" rx="12" fill="#ffffff" />
          <path d="M104 168 L296 168 L296 222 Q200 234 104 222 Z" fill={p.main} />
          <path d="M104 192 L296 192" stroke={p.accent} strokeWidth="10" />
          <line x1="126" y1="222" x2="126" y2="240" stroke={p.ink} strokeOpacity="0.5" strokeWidth="6" />
          <line x1="274" y1="222" x2="274" y2="240" stroke={p.ink} strokeOpacity="0.5" strokeWidth="6" />
        </g>
      )
    case 'blanket':
      return (
        <g {...ink}>
          <path d="M126 208 Q164 192 200 208 Q236 224 274 208 L274 238 Q236 252 200 238 Q164 224 126 238 Z" fill={p.soft} />
          <path d="M126 166 Q164 150 200 166 Q236 182 274 166 L274 208 Q236 224 200 208 Q164 192 126 208 Z" fill="#ffffff" />
          <path d="M126 124 Q164 108 200 124 Q236 140 274 124 L274 166 Q236 182 200 166 Q164 150 126 166 Z" fill={p.main} />
          <path d="M140 140 Q200 158 260 140" fill="none" stroke={p.accent} strokeWidth="7" />
        </g>
      )
    case 'towel':
      return (
        <g {...ink}>
          <line x1="118" y1="82" x2="282" y2="82" stroke={p.ink} strokeOpacity="0.45" strokeWidth="7" />
          <circle cx="118" cy="82" r="8" fill={p.accent} />
          <circle cx="282" cy="82" r="8" fill={p.accent} />
          <path d="M148 82 L252 82 L252 232 Q200 244 148 232 Z" fill={p.main} />
          <path d="M148 196 L252 196 M148 212 L252 212" stroke="#fff" strokeOpacity="0.65" strokeWidth="7" />
          <path d="M148 104 L252 104" stroke={p.soft} strokeWidth="10" />
        </g>
      )
    case 'pillow':
      return (
        <g {...ink} transform="rotate(-4 200 160)">
          <rect x="112" y="96" width="176" height="128" rx="42" fill="#ffffff" />
          <rect x="130" y="112" width="140" height="96" rx="32" fill="none" stroke={p.soft} strokeWidth="5" strokeDasharray="8 7" />
          <circle cx="200" cy="160" r="13" fill={p.accent} />
          <circle cx="200" cy="160" r="5" fill="#fff" stroke="none" />
        </g>
      )
    default:
      return (
        <g {...ink}>
          <path d="M200 52 q14 0 14 12 q0 10 -14 14" fill="none" stroke={p.ink} strokeOpacity="0.5" strokeWidth="6" />
          <path d="M200 78 L262 112 M200 78 L138 112" stroke={p.ink} strokeOpacity="0.5" strokeWidth="6" fill="none" />
          <path d="M152 104 L182 90 Q200 102 218 90 L248 104 L266 138 L238 148 L238 232 L162 232 L162 148 L134 138 Z" fill={p.main} />
          <line x1="200" y1="104" x2="200" y2="232" stroke="#fff" strokeOpacity="0.55" strokeWidth="4" />
          <circle cx="200" cy="128" r="3.5" fill="#fff" stroke="none" />
          <circle cx="200" cy="150" r="3.5" fill="#fff" stroke="none" />
          <circle cx="200" cy="172" r="3.5" fill="#fff" stroke="none" />
        </g>
      )
  }
}

export function GenericProductArt({ product, className }: { product: ProductImageProduct; className?: string }) {
  const { kind, label, palette: p } = genericProductImage(product)
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  return (
    <svg viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice" role="img"
      aria-label={`صورة توضيحية — ${label}`} className={className}>
      <defs>
        <linearGradient id={`bg-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={p.bgFrom} />
          <stop offset="100%" stopColor={p.bgTo} />
        </linearGradient>
      </defs>
      <rect width="400" height="300" fill={`url(#bg-${uid})`} />
      <circle cx="330" cy="56" r="30" fill={p.sun} opacity="0.85" />
      <path d="M96 300 L96 128 Q96 44 200 44 Q304 44 304 128 L304 300 Z" fill={p.arch} opacity="0.55" />
      <circle cx="66" cy="96" r="5" fill={p.soft} />
      <circle cx="344" cy="150" r="6" fill={p.soft} />
      <circle cx="52" cy="196" r="4" fill={p.accent} opacity="0.7" />
      <ellipse cx="200" cy="252" rx="96" ry="13" fill={p.ink} opacity="0.10" />
      <Garment kind={kind} p={p} />
    </svg>
  )
}

export function ProductImage({
  product, className, showBadge = false,
}: {
  product: ProductImageProduct
  className?: string
  showBadge?: boolean
}) {
  const [failed, setFailed] = useState(false)
  const [genericFailed, setGenericFailed] = useState(false)
  const real = hasRealImage(product.image) && !failed
  const generic = genericProductImage(product)
  const photo = genericFailed ? null : genericPhotoPath(generic.kind)
  return (
    <div className={cn('relative overflow-hidden bg-[#faf9f7]', className)}>
      {real ? (
        <img src={String(product.image).trim()} alt={product.name} loading="lazy"
          onError={() => setFailed(true)} className="h-full w-full object-cover" />
      ) : photo ? (
        <img src={photo} alt={`صورة توضيحية — ${generic.label}`} loading="lazy"
          onError={() => setGenericFailed(true)} className="h-full w-full object-cover" />
      ) : (
        <GenericProductArt product={product} className="h-full w-full" />
      )}
      {showBadge && !real && (
        <span className="absolute bottom-2 start-2 rounded-full bg-white/85 px-2 py-0.5 text-[9px] font-black text-[#6b7280] backdrop-blur">
          صورة توضيحية
        </span>
      )}
    </div>
  )
}

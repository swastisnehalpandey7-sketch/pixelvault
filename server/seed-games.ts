import type { Game, SystemRequirements, GameEdition, Genre, Platform } from '../src/types/game';
import { readFileSync } from 'node:fs';

export interface GameRow {
  id: string;
  slug: string;
  title: string;
  publisher: string | null;
  developer: string | null;
  release_year: number | null;
  platform: string;
  genres_json: string;
  cover_image: string | null;
  banner_image: string | null;
  description: string | null;
  features_json: string;
  price_paise: number;
  discount_percent: number;
  is_premium: number;
  is_featured: number;
  is_flash_deal: number;
  is_published: number;
  price_pending: number;
  store_url: string;
  flash_ends_hours: number | null;
  rating: number;
  rating_count: number;
  metacritic: number;
  stock: number;
  seller_json: string;
  editions_json: string;
  keys_json: string;
  download_url: string;
  download_size: string | null;
  download_note: string | null;
  min_specs_json: string;
  rec_specs_json: string;
  created_at: string;
  updated_at: string;
}

const parse = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return (JSON.parse(raw) ?? fallback) as T;
  } catch {
    return fallback;
  }
};

export const rupees = (paise: number) => Math.round(paise) / 100;

/**
 * Strips the restricted parts of a game for non-admin visitors:
 *  - `availableKeys` is the unsold license-key vault and must never be public.
 *  - `downloadUrl` is the Google Drive mirror, which is only handed out after
 *    a successful payment via a paid order.
 */
export const publicGame = (game: Game, isAdmin: boolean): Partial<Game> => {
  if (isAdmin) return game;
  const { availableKeys, downloadUrl, ...rest } = game;
  // A shared paid-download link supports the configured finite unit cap. A
  // key-only listing can promise only the real keys in its pool, and a listing
  // with no delivery method must never look purchasable.
  const publicStock = downloadUrl ? game.stock : availableKeys?.length || 0;
  return { ...rest, stock: publicStock };
};

export const rowToGame = (row: GameRow): Game => {
  const availableKeys = parse<string[]>(row.keys_json, []);
  const hasDownloadLink = Boolean(row.download_url);
  const deliveryMethod = availableKeys.length > 0
    ? hasDownloadLink ? 'license-key-and-download' : 'license-key'
    : hasDownloadLink ? 'download-link' : 'not-configured';
  return ({
  id: row.id,
  title: row.title,
  slug: row.slug,
  coverImage: row.cover_image || '',
  bannerImage: row.banner_image || undefined,
  publisher: row.publisher || 'Independent Seller',
  developer: row.developer || undefined,
  releaseYear: row.release_year || 'Details pending',
  platform: row.platform as Platform,
  genres: parse<Genre[]>(row.genres_json, []),
  originalPrice: rupees(row.price_paise),
  discountPercent: row.discount_percent,
  isPremiumTier: !!row.is_premium,
  rating: row.rating,
  ratingCount: row.rating_count,
  metacriticScore: row.metacritic,
  stock: row.stock,
  isFeatured: !!row.is_featured,
  isFlashDeal: !!row.is_flash_deal,
  isPublished: !!row.is_published,
  pricePending: !!row.price_pending,
  storeUrl: row.store_url || undefined,
  flashEndsHours: row.flash_ends_hours || undefined,
  description: row.description || '',
  features: parse<string[]>(row.features_json, []),
  systemSpecs: {
    minimum: parse<SystemRequirements>(row.min_specs_json, {} as SystemRequirements),
    recommended: parse<SystemRequirements>(row.rec_specs_json, {} as SystemRequirements)
  },
  editions: parse<GameEdition[]>(row.editions_json, []),
  seller: parse(row.seller_json, { id: 'store', name: 'PixelVault Store', verified: true, rating: '100%', salesCount: 0 }),
  availableKeys,
  deliveryReady: deliveryMethod !== 'not-configured',
  deliveryMethod,
  downloadUrl: row.download_url || undefined,
  downloadSize: row.download_size || undefined,
  downloadNote: row.download_note || undefined
  });
};

const MIN: SystemRequirements = {
  os: 'Windows 10 64-bit',
  cpu: 'Intel Core i5-10400 / AMD Ryzen 5 3600',
  ram: '8 GB RAM',
  gpu: 'NVIDIA GTX 1060 6GB / AMD RX 580 8GB',
  storage: '50 GB SSD',
  directX: 'DirectX 12',
  targetResolution: '1080p @ 60 FPS'
};

const REC: SystemRequirements = {
  os: 'Windows 11 64-bit',
  cpu: 'Intel Core i7-12700K / AMD Ryzen 7 5800X3D',
  ram: '16 GB DDR5',
  gpu: 'NVIDIA RTX 3060 Ti / AMD RX 6700 XT',
  storage: '50 GB NVMe SSD',
  directX: 'DirectX 12 Ultimate',
  targetResolution: '1440p @ 60+ FPS'
};

const stdEditions = (platform: string, premium: boolean): GameEdition[] => [
  {
    id: 'std',
    name: 'Standard Edition',
    badge: 'Base Key',
    priceDelta: 0,
    features: [`Full Game ${platform} Key`]
  },
  ...(premium
    ? [
        {
          id: 'deluxe',
          name: 'Deluxe Key Bundle',
          badge: 'Premium Edition',
          priceDelta: 999,
          features: [`Full Game ${platform} Key`, 'Bonus digital soundtrack & art book']
        }
      ]
    : [])
];

export interface SeedGame {
  id: string;
  title: string;
  publisher: string;
  developer: string;
  platform: string;
  genres: Genre[];
  price: number;
  discountPercent: number;
  stock: number;
  isPremium: boolean;
  isFeatured?: boolean;
  isFlashDeal?: boolean;
  flashEndsHours?: number;
  cover: string;
  banner?: string;
  description: string;
  features: string[];
  downloadUrl: string;
  downloadSize: string;
  keys: string[];
  isPublished?: boolean;
  pricePending?: boolean;
  releaseYear?: number;
  storeUrl?: string;
  listPrice?: number;
  systemSpecs?: { minimum: SystemRequirements; recommended: SystemRequirements };
}

const unsplash = (id: string) =>
  `https://images.unsplash.com/${id}?auto=format&fit=crop&w=900&q=80`;

const LEGACY_DEMO_GAMES: SeedGame[] = [
  {
    id: 'game-gta6',
    title: 'Grand Theft Auto VI: PC Vault Edition',
    publisher: 'Rockstar Games',
    developer: 'Rockstar North',
    platform: 'Rockstar Games',
    genres: ['Open World Crime', 'Action Adventure'],
    price: 5999,
    discountPercent: 25,
    stock: 45,
    isPremium: true,
    isFeatured: true,
    isFlashDeal: true,
    flashEndsHours: 18,
    cover: unsplash('photo-1492144534655-ae79c964c9d7'),
    description:
      'The biggest entertainment blockbuster in human history arrives on PC with uncapped framerates, full ray tracing and a dynamic Vice City criminal empire.',
    features: [
      'Full ray traced global illumination with DLSS / FSR support',
      'Massive contiguous Leonida state with interior physics',
      'Next-generation PC server infrastructure',
      'Pre-order bonus: High-Roller Cash & Supercar bundle'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1gta6-pc-vault-edition-drive-mirror',
    downloadSize: '148.5 GB',
    keys: ['GTA6-9901-VICE-88A2', 'GTA6-4412-LEON-77K9', 'GTA6-3390-CITY-55P4']
  },
  {
    id: 'game-re9',
    title: 'Resident Evil 9: Revenant Dawn',
    publisher: 'Capcom',
    developer: 'Capcom Dev 1',
    platform: 'Steam',
    genres: ['Survival Horror', 'Action Adventure'],
    price: 4999,
    discountPercent: 40,
    stock: 28,
    isPremium: true,
    isFlashDeal: true,
    flashEndsHours: 12,
    cover: unsplash('photo-1511512578047-dfb367046420'),
    description:
      'Survive the nightmare in the next chapter of the Resident Evil saga, with fully destructible environments and a re-imagined fear system.',
    features: [
      'Photorealistic next-gen visuals with dynamic lighting',
      'Revamped inventory and crafting system',
      'Full cross-save between campaign and Mastermind mode'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1re9-revenant-dawn-drive-mirror',
    downloadSize: '68.4 GB',
    keys: ['RE9-8831-APHL-99K2', 'RE9-4417-NVIL-22B8']
  },
  {
    id: 'game-fh6',
    title: 'Forza Horizon 6: Horizon Pacific',
    publisher: 'Xbox Game Studios',
    developer: 'Xbox Game Studios',
    platform: 'Steam',
    genres: ['Open World Racing', 'Action Adventure'],
    price: 4999,
    discountPercent: 35,
    stock: 36,
    isPremium: true,
    isFlashDeal: true,
    flashEndsHours: 9,
    cover: unsplash('photo-1511919884226-fd3cad34687c'),
    description:
      'Race across a reimagined Pacific coastline with dynamic weather, hundreds of licensed cars and the deepest open world in Horizon history.',
    features: [
      'Hundreds of licensed cars and motorbikes',
      'Dynamic Pacific coastline weather system',
      'Cross-platform play with Xbox and PC players'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1fh6-horizon-pacific-drive-mirror',
    downloadSize: '110.2 GB',
    keys: ['FH6-1120-PACF-3K7D', 'FH6-7742-CSTL-91MX']
  },
  {
    id: 'game-mhwilds',
    title: 'Monster Hunter Wilds: Master Hunter',
    publisher: 'Capcom',
    developer: 'Capcom',
    platform: 'Steam',
    genres: ['Action RPG', 'Action Adventure'],
    price: 4999,
    discountPercent: 30,
    stock: 52,
    isPremium: true,
    cover: unsplash('photo-1551103782-8ab07afd45c1'),
    description:
      'Hunt apex monsters in a seamless, borderless wilderness where the environment reacts to every step you take.',
    features: [
      'Seamless borderless wilderness exploration',
      'New clutch and mount-driven combat',
      '4K HDR support with full controller remapping'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1mh-wilds-master-hunter-drive-mirror',
    downloadSize: '84.0 GB',
    keys: ['MHW-4417-WILD-8Q2L', 'MHW-9003-HUNT-55RZ']
  },
  {
    id: 'game-cp2077',
    title: 'Cyberpunk 2077: Phantom Liberty (Ultimate Edition)',
    publisher: 'CD PROJEKT RED',
    developer: 'CD PROJEKT RED',
    platform: 'Steam',
    genres: ['Sci-Fi Shooter', 'Action RPG'],
    price: 3999,
    discountPercent: 55,
    stock: 40,
    isPremium: true,
    isFlashDeal: true,
    flashEndsHours: 6,
    cover: unsplash('photo-1518709268805-4e9042af9f23'),
    description:
      'Night City never sleeps. Sift through the neon-soaked streets in the definitive Cyberpunk 2077 experience with path tracing and 4K ray tracing.',
    features: [
      'Full ray tracing with path tracing option',
      'Over 150 hours of content including Phantom Liberty',
      'NVIDIA DLSS 3.5 and AMD FSR 3 support'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1cyberpunk-phantom-liberty-drive-mirror',
    downloadSize: '76.8 GB',
    keys: ['CP2077-1001-VAULT-22A8', 'CP2077-1002-PHNT-77K9', 'CP2077-1003-NITE-04B1']
  },
  {
    id: 'game-eldenring',
    title: 'Elden Ring: Shadow of the Erdtree Edition',
    publisher: 'Bandai Namco',
    developer: 'FromSoftware',
    platform: 'Steam',
    genres: ['Action RPG', 'Action Adventure'],
    price: 4999,
    discountPercent: 45,
    stock: 22,
    isPremium: true,
    isFlashDeal: true,
    flashEndsHours: 15,
    cover: unsplash('photo-1518709594023-6eab9bab7b23'),
    description:
      'Rise, Tarnished, and face the inevitable judgement of the Erdtree in the expanded epic that redefined action RPGs.',
    features: [
      'Shadow of the Erdtree expansion included',
      'Seamless open world with full ray tracing support',
      'Over 100 unique weapons and new playable characters'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1elden-ring-shadow-erdtree-drive-mirror',
    downloadSize: '62.5 GB',
    keys: ['ER-5561-ERDT-9T4W', 'ER-7788-TREE-20LP']
  },
  {
    id: 'game-blackops',
    title: 'Call of Duty: Black Ops 6 (Cross-Gen Vault)',
    publisher: 'Electronic Arts',
    developer: 'Treyarch',
    platform: 'Steam',
    genres: ['Sci-Fi Shooter', 'Tactical Extraction'],
    price: 5599,
    discountPercent: 35,
    stock: 64,
    isPremium: false,
    cover: unsplash('photo-1542751371-adc38448a05e'),
    description:
      'The flagship Call of Duty release, with a fully connected campaign, ranked multiplayer and the return of the black site.',
    features: [
      'Fully connected campaign with branching missions',
      'Return of the iconic black site stealth gameplay',
      'Cross-generation and cross-play support'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1bo6-cross-gen-vault-drive-mirror',
    downloadSize: '128.0 GB',
    keys: ['BO6-2244-CFGN-7H1Q', 'BO6-8830-OPRS-55NE']
  },
  {
    id: 'game-stalker2',
    title: 'S.T.A.L.K.E.R. 2: Heart of Chornobyl',
    publisher: 'Xbox Game Studios',
    developer: 'GSC Game World',
    platform: 'Steam',
    genres: ['Tactical Extraction', 'Sci-Fi Shooter'],
    price: 3999,
    discountPercent: 50,
    stock: 30,
    isPremium: true,
    cover: unsplash('photo-1533669955142-6a73332af4db'),
    description:
      'Return to the Zone in a seamless irradiated open world shaped by dynamic storms, mutants and faction wars.',
    features: [
      'Seamless irradiated Zone exploration',
      'Dynamic weather, storms and anomalies',
      'Extensive weapon crafting and upgrade system'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1stalker2-heart-chornobyl-drive-mirror',
    downloadSize: '132.4 GB',
    keys: ['ST2-3310-ZONE-4K8P', 'ST2-6621-CHRN-19ZT']
  },

  /* ----------------------------------------------------------------------
   * Second wave of the catalogue.
   *
   * Every cover id below was checked with a live HEAD request before being
   * committed, because these are hotlinked from a third party and a 404 would
   * leave a broken image on the card. Prefer a verified id over a guess.
   * -------------------------------------------------------------------- */
  {
    id: 'game-witcher4',
    title: 'The Witcher 4: Sirens of the Deep',
    publisher: 'CD PROJEKT RED',
    developer: 'CD PROJEKT RED',
    platform: 'Steam',
    genres: ['Action RPG', 'Open World Crime'],
    price: 4499,
    discountPercent: 30,
    stock: 3,
    isPremium: true,
    isFeatured: true,
    cover: unsplash('photo-1518709268805-4e9042af9f23'),
    description:
      'The Continent returns in a new chapter of monster hunting, with a denser open world and a rebuilt sign system built for next-gen hardware.',
    features: [
      'Rebuilt monster sign system with contextual audio cues',
      'Full ray tracing with path-traced volumetrics',
      'New-Cygni seamless world with vertical layering',
      'Director-driven open world with systemic storylines'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1witcher4-sirens-deep-mirror',
    downloadSize: '96.2 GB',
    keys: ['W4-7001-SIGN-33A2', 'W4-7002-CYGN-18K4']
  },
  {
    id: 'game-death-stranding2',
    title: 'Death Stranding 2: On the Beach',
    publisher: 'Sony Interactive Entertainment',
    developer: 'Kojima Productions',
    platform: 'Steam',
    genres: ['Sci-Fi Shooter', 'Open World Crime'],
    price: 3999,
    discountPercent: 20,
    stock: 3,
    isPremium: false,
    isFeatured: true,
    cover: unsplash('photo-1526628953301-3e589a6a8b74'),
    description:
      'Kojima Hideo returns with a prequel set between the first game and Metal Gear Solid V, built around a wider strand system and deeper weather simulation.',
    features: [
      'Physically simulated strand network with dynamic terrain deformation',
      'New weather system with real-time particle clouds',
      'Dual protagonists with branching narrative convergence',
      'Performance mode targeting 60 FPS at native 1440p'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1deathstranding2-onbeach-mirror',
    downloadSize: '88.7 GB',
    keys: ['DS2-4410-STRD-77B2', 'DS2-4411-RAIN-90LK']
  },
  {
    id: 'game-kingdom-come',
    title: 'Kingdom Come: Deliverance II',
    publisher: 'Warhorse Studios',
    developer: 'Warhorse Studios',
    platform: 'Steam',
    genres: ['Action RPG', 'Open World Crime'],
    price: 2999,
    discountPercent: 35,
    stock: 3,
    isPremium: false,
    isFlashDeal: true,
    flashEndsHours: 12,
    cover: unsplash('photo-1541899481282-d53bffe3c35d'),
    description:
      'A ground-level medieval RPG with a living economy, a reputation system that tracks individual villagers, and no quest markers telling you where to go.',
    features: [
      'Living village economy with real trade routes and shortages',
      'No quest markers — navigate by reputation and rumour',
      'Dynamic reputation with individual NPCs',
      'Photorealistic 4K with volumetric lighting'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1kcd2-bohemia-mirror',
    downloadSize: '121.0 GB',
    keys: ['KCD2-2210-BOHM-4T5E', 'KCD2-2211-RPVT-61NQ']
  },
  {
    id: 'game-helldivers2',
    title: 'Helldivers II: Democracy Void',
    publisher: 'Arrowhead Game Studios',
    developer: 'Arrowhead Game Studios',
    platform: 'Steam',
    genres: ['Sci-Fi Shooter', 'Tactical Extraction'],
    price: 1999,
    discountPercent: 15,
    stock: 4,
    isPremium: false,
    cover: unsplash('photo-1542751110-97427bbecf20'),
    description:
      'Four-player co-op orbital warfare with a rework of the planetary control system, where every reinforcement call is a global political decision.',
    features: [
      'Reworked galactic war with real-time territory control',
      'Four-player online co-op up to 8 players',
      'Expanded stratagem pool with vehicle support',
      'Progression that persists across the season'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1helldivers2-democracyvoid-mirror',
    downloadSize: '54.3 GB',
    keys: ['HD2-8810-MSTR-22QP', 'HD2-8811-VRTX-70LM', 'HD2-8812-DSTR-15RX']
  },
  {
    id: 'game-frostpunk2',
    title: 'Frostpunk 2: Beyond the Ice',
    publisher: '11 bit studios',
    developer: '11 bit studios',
    platform: 'Steam',
    genres: ['Survival Horror', 'Tactical Extraction'],
    price: 2499,
    discountPercent: 25,
    stock: 3,
    isPremium: false,
    cover: unsplash('photo-1519452575417-564c1401ecc0'),
    description:
      'A city-building survival sequel where the challenge is no longer the cold but the society you build inside the walls.',
    features: [
      'New survival layer built around hope rather than heat',
      'Plausible simulation with chained consequences',
      'Full mod support on PC at launch',
      'Stormfront scenarios with branching events'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1frostpunk2-beyondice-mirror',
    downloadSize: '42.8 GB',
    keys: ['FP2-3300-COLD-91ZP', 'FP2-3301-HOPE-4WKD']
  },
  {
    id: 'game-assassinshadows',
    title: "Assassin's Creed Shadows: Sengoku Vault",
    publisher: 'Ubisoft',
    developer: 'Ubisoft Bordeaux',
    platform: 'Ubisoft Connect',
    genres: ['Action Adventure', 'Open World Crime'],
    price: 3499,
    discountPercent: 40,
    stock: 3,
    isPremium: true,
    isFlashDeal: true,
    flashEndsHours: 8,
    cover: unsplash('photo-1509198397868-475647b2a1e5'),
    description:
      'A Sengoku-era Japan built as a single seamless province, with dual protagonists and a stealth system that rewards patience over speed.',
    features: [
      'Seamless single-province map with no loading screens',
      'Dual protagonist gameplay with a shared progression track',
      'Reimagined stealth with crowd blending and NPC suspicion',
      'Full seasonal weather affecting traversal'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1acshadows-sengoku-mirror',
    downloadSize: '78.4 GB',
    keys: ['ACSH-6600-SENG-31KR', 'ACSH-6601-NAGW-88TS']
  },
  {
    id: 'game-eldenring',
    title: 'Elden Ring: Nightreign Deluxe',
    publisher: 'Bandai Namco',
    developer: 'FromSoftware',
    platform: 'Steam',
    genres: ['Action RPG', 'Survival Horror'],
    price: 2799,
    discountPercent: 18,
    stock: 3,
    isPremium: true,
    cover: unsplash('photo-1538481199705-c710c4e965fc'),
    description:
      'A standalone multiplayer spin on the Lands Between, with three-player expeditions that scale the world rather than shrinking the arena.',
    features: [
      'Three-player co-op expeditions with scalable difficulty',
      'Nightreign cycle that permanently alters the world state',
      'New class roster with cross-build synergy mechanics',
      'Ray traced lighting at 60 FPS on a mid-range GPU'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1eldenring-nightreign-mirror',
    downloadSize: '64.1 GB',
    keys: ['ER-NR-1140-CYCL-77A9', 'ER-NR-1141-EXPED-02MZ']
  },
  {
    id: 'game-mecharevolution',
    title: 'Mech Revolution: Frontline Protocol',
    publisher: 'NexusVault Publishing',
    developer: 'Ironclad Studio',
    platform: 'Steam',
    genres: ['Tactical Extraction', 'Sci-Fi Shooter'],
    price: 1799,
    discountPercent: 45,
    stock: 5,
    isPremium: false,
    isFlashDeal: true,
    flashEndsHours: 20,
    cover: unsplash('photo-1560419015-7c427e8ae5ba'),
    description:
      'A mech extraction shooter where salvaging under time pressure is the entire economy, and every sortie risks a permanently damaged frame.',
    features: [
      'Persistent damage model that follows your frame between sorties',
      'Extraction-loop economy with a player-driven parts market',
      'Six chassis classes with fully simulated ballistics',
      'Cross-play between PC and console builds'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1mechrev-frontline-mirror',
    downloadSize: '38.6 GB',
    keys: ['MREV-5500-FRML-88QT', 'MREV-5501-SALV-14WD', 'MREV-5502-BALL-63NP']
  },
  {
    id: 'game-ninelegends',
    title: 'Nine Realms: Ashes of the Phoenix',
    publisher: 'NexusVault Publishing',
    developer: 'Lantern Interactive',
    platform: 'Epic Games',
    genres: ['Action RPG', 'Open World Crime'],
    price: 1599,
    discountPercent: 20,
    stock: 5,
    isPremium: false,
    cover: unsplash('photo-1600861194942-f883de0dfe96'),
    description:
      'A wuxia-flavoured action RPG across nine connected realms, where travel between regions is a journey rather than a loading menu.',
    features: [
      'Nine seamless realms with no fast travel loading',
      'Wuxia combat with stance-based parry timing windows',
      'Factions that react to how you resolve their conflicts',
      'Photo mode with cinematic depth-of-field controls'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1ninerealms-ashes-mirror',
    downloadSize: '46.9 GB',
    keys: ['NR-9001-ASHES-77TR', 'NR-9002-REALM-14KD', 'NR-9003-PHX-5WLM']
  },
  {
    id: 'game-cruisezero',
    title: 'Cruise Zero: Apex Circuit',
    publisher: 'NexusVault Publishing',
    developer: 'Slipstream Works',
    platform: 'Steam',
    genres: ['Open World Racing', 'Action Adventure'],
    price: 2299,
    discountPercent: 30,
    stock: 4,
    isPremium: false,
    cover: unsplash('photo-1503376780353-7e6692767b70'),
    description:
      'A racing game built on a fictional coastal circuit, with a physics model tuned for weight transfer rather than lap-time grinding.',
    features: [
      'Weight-transfer physics model with a real suspension solver',
      'Four fictional circuits with dynamic weather and time of day',
      'Track-day and career modes with driver progression',
      'Full wheel and force-feedback support'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1cruisezero-apexcircuit-mirror',
    downloadSize: '71.5 GB',
    keys: ['CZ-4400-APEX-19TR', 'CZ-4401-CIRCU-63MW', 'CZ-4402-DRIFT-8HKQ']
  },
  {
    id: 'game-ashenfall',
    title: 'Ashenfall: Last Light Keep',
    publisher: 'NexusVault Publishing',
    developer: 'Greywater Studio',
    platform: 'GOG.com',
    genres: ['Survival Horror', 'Tactical Extraction'],
    price: 1399,
    discountPercent: 50,
    stock: 6,
    isPremium: false,
    isFlashDeal: true,
    flashEndsHours: 6,
    cover: unsplash('photo-1550745165-9bc0b252726f'),
    description:
      'A co-op survival horror extraction set in a decaying lighthouse complex, where light is a finite resource you compete over.',
    features: [
      'Three-player co-op with voice proximity chat',
      'Finite light resource that forces route planning',
      'Permadeath encounters with persistent world damage',
      'Six-hour campaign plus an endless night mode'
    ],
    downloadUrl: 'https://drive.google.com/drive/folders/1ashenfall-lastlight-mirror',
    downloadSize: '33.4 GB',
    keys: ['AF-2200-KEEP-91NX', 'AF-2201-LIGHT-4TRW', 'AF-2202-DAKNG-27QM', 'AF-2203-COOP-5VZB']
  },
  {
    id: 'game-baldurs-gate-3',
    title: "Baldur's Gate 3",
    releaseYear: 2023,
    storeUrl: 'https://store.steampowered.com/app/1086940/Baldurs_Gate_3/',
    publisher: 'Larian Studios',
    developer: 'Larian Studios',
    platform: 'Steam',
    genres: ['Action RPG', 'Action Adventure'],
    price: 0,
    discountPercent: 0,
    stock: 0,
    isPremium: false,
    cover: 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1086940/header.jpg',
    description: 'A party-based role-playing game set in the Forgotten Realms. Play alone or in co-op, and shape the story through your choices.',
    features: ['Single-player campaign', 'Online co-op', 'Choices shape the story'],
    downloadUrl: '',
    downloadSize: '',
    keys: [],
    isPublished: true,
    pricePending: true
  },
  {
    id: 'game-hades-2',
    title: 'Hades II',
    releaseYear: 2025,
    storeUrl: 'https://store.steampowered.com/app/1145350/HADES_II/',
    publisher: 'Supergiant Games',
    developer: 'Supergiant Games',
    platform: 'Steam',
    genres: ['Action RPG', 'Action Adventure'],
    price: 0,
    discountPercent: 0,
    stock: 0,
    isPremium: false,
    cover: 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1145350/header.jpg',
    description: 'A single-player action roguelike and sequel to Hades, rooted in Greek myth and the Underworld.',
    features: ['Single-player action roguelike', 'Greek mythology setting', 'Repeated runs with evolving progression'],
    downloadUrl: '',
    downloadSize: '',
    keys: [],
    isPublished: true,
    pricePending: true
  },
  {
    id: 'game-red-dead-redemption-2',
    title: 'Red Dead Redemption 2',
    releaseYear: 2019,
    storeUrl: 'https://store.steampowered.com/app/1174180/Red_Dead_Redemption_2/',
    publisher: 'Rockstar Games',
    developer: 'Rockstar Games',
    platform: 'Steam',
    genres: ['Open World Crime', 'Action Adventure'],
    price: 0,
    discountPercent: 0,
    stock: 0,
    isPremium: false,
    cover: 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1174180/header.jpg',
    description: 'An open-world western action-adventure with a single-player story and Red Dead Online.',
    features: ['Single-player story', 'Open-world exploration', 'Red Dead Online'],
    downloadUrl: '',
    downloadSize: '',
    keys: [],
    isPublished: true,
    pricePending: true
  },
  {
    id: 'game-cyberpunk-2077-ultimate',
    title: 'Cyberpunk 2077: Ultimate Edition',
    releaseYear: 2020,
    storeUrl: 'https://store.steampowered.com/bundle/32470/2077/',
    publisher: 'CD PROJEKT RED',
    developer: 'CD PROJEKT RED',
    platform: 'Steam',
    genres: ['Action RPG', 'Sci-Fi Shooter'],
    price: 0,
    discountPercent: 0,
    stock: 0,
    isPremium: false,
    cover: 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1091500/header.jpg',
    description: 'An open-world role-playing game set in Night City. Steam’s Ultimate Edition bundle includes Cyberpunk 2077 and Phantom Liberty.',
    features: ['Single-player role-playing game', 'Open-world Night City setting', 'Phantom Liberty included in the Steam Ultimate Edition bundle'],
    downloadUrl: '',
    downloadSize: '',
    keys: [],
    isPublished: true,
    pricePending: true
  },
  {
    id: 'game-elden-ring',
    title: 'Elden Ring',
    releaseYear: 2022,
    storeUrl: 'https://store.steampowered.com/app/1245620/ELDEN_RING/',
    publisher: 'Bandai Namco Entertainment',
    developer: 'FromSoftware',
    platform: 'Steam',
    genres: ['Action RPG', 'Action Adventure'],
    price: 0,
    discountPercent: 0,
    stock: 0,
    isPremium: false,
    cover: 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/1245620/header.jpg',
    description: 'An action role-playing game set in the Lands Between, developed by FromSoftware.',
    features: ['Single-player action RPG', 'Open-world exploration', 'Online multiplayer features'],
    downloadUrl: '',
    downloadSize: '',
    keys: [],
    isPublished: true,
    pricePending: true
  }
];

// Catalog records are built from Steam's India store metadata. Prices store the
// current regular list price; the configured 60% reduction makes buyer price
// exactly 40% of that reference price. Inventory remains empty until real keys
// are supplied by the store operator.
export const SEED_GAMES: SeedGame[] = JSON.parse(
  readFileSync(new URL('./aaa-games.json', import.meta.url), 'utf8')
) as SeedGame[];

export const seedDefaults = {
  minSpecs: MIN,
  recSpecs: REC,
  editions: stdEditions
};

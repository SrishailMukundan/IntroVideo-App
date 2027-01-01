import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Mic,
  Minimize2,
  Monitor,
  Sparkles,
  Volume2,
} from 'lucide-react';
import { TempleBackdrop, TempleStation } from '../temple/TempleBackdrop';
import { TempleIcon, TempleIconName } from '../temple/TempleIcon';
import { CanonicalCharacter } from '../types';

export type BharatDisplayMode = 'kiosk' | 'hologram';

interface BharatHeritageLiveViewProps {
  mode: BharatDisplayMode;
  characters?: CanonicalCharacter[];
  isPreview?: boolean;
  onExitPreview?: () => void;
  onSwitchMode?: (mode: BharatDisplayMode) => void;
}

interface LanguageOption {
  code: string;
  nativeName: string;
  englishName: string;
  greeting: string;
  subtitle: string;
  enterLabel: string;
  guidesLabel: string;
}

interface HeritageGuide {
  id: string;
  name: string;
  role: string;
  era: string;
  summary: string;
  greeting: string;
  imageUrl?: string;
}

interface SacredVerse {
  id: string;
  source: string;
  devanagari: string;
  transliteration: string;
  translation: string;
  reflection: string;
}

interface HeritageStory {
  id: string;
  title: string;
  tradition: string;
  summary: string;
  highlights: string[];
}

const SYNC_CHANNEL_NAME = 'bhl-temple-display-sync';
const IDLE_RETURN_MS = 180_000;

const LANGUAGES: LanguageOption[] = [
  {
    code: 'en',
    nativeName: 'English',
    englishName: 'English',
    greeting: 'Namaste & Welcome',
    subtitle:
      'Step into the evening sanctuary of the Livermore Shiva-Vishnu Temple to converse with heritage guides, listen to timeless verses, and explore living traditions.',
    enterLabel: 'Enter the Hall',
    guidesLabel: 'Meet the Guides',
  },
  {
    code: 'hi',
    nativeName: 'हिन्दी',
    englishName: 'Hindi',
    greeting: 'नमस्ते एवं स्वागत है',
    subtitle:
      'लिवरमोर शिव-विष्णु मंदिर के हिंदू हेरिटेज हॉल में पधारें — आचार्यों से संवाद करें, वैदिक मंत्र सुनें और सनातन परंपरा को जानें।',
    enterLabel: 'हॉल में प्रवेश करें',
    guidesLabel: 'मार्गदर्शकों से मिलें',
  },
  {
    code: 'ta',
    nativeName: 'தமிழ்',
    englishName: 'Tamil',
    greeting: 'வணக்கம், நல்வரவு',
    subtitle:
      'லிவர்மோர் சிவா-விஷ்ணு ஆலய பாரம்பரிய மண்டபத்திற்கு வருக — ஆச்சார்யர்களுடன் உரையாடி, வேத சுலோகங்களையும் கோயில் மரபுகளையும் அறிந்திடுங்கள்.',
    enterLabel: 'மண்டபத்தில் நுழைய',
    guidesLabel: 'வழிகாட்டிகளைச் சந்திக்க',
  },
  {
    code: 'te',
    nativeName: 'తెలుగు',
    englishName: 'Telugu',
    greeting: 'నమస్కారం, స్వాగతం',
    subtitle:
      'లివర్‌మోర్ శివ-విష్ణు ఆలయ హిందూ హెరిటేజ్ హాల్‌కు స్వాగతం — ఆచార్యులతో సంభాషించి, పవిత్ర శ్లోకాలు మరియు సంప్రదాయాలను తెలుసుకోండి.',
    enterLabel: 'హాల్‌లోకి ప్రవేశించండి',
    guidesLabel: 'మార్గదర్శకులను కలవండి',
  },
  {
    code: 'kn',
    nativeName: 'ಕನ್ನಡ',
    englishName: 'Kannada',
    greeting: 'ನಮಸ್ಕಾರ, ಸುಸ್ವಾಗತ',
    subtitle:
      'ಲಿವರ್‌ಮೋರ್ ಶಿವ-ವಿಷ್ಣು ದೇವಾಲಯದ ಹಿಂದೂ ಹೆರಿಟೇಜ್ ಹಾಲ್‌ಗೆ ಸ್ವಾಗತ — ಆಚಾರ್ಯರೊಂದಿಗೆ ಸಂವಾದ ನಡೆಸಿ, ಶ್ಲೋಕಗಳು ಮತ್ತು ಪರಂಪರೆಯನ್ನು ಅರಿಯಿರಿ.',
    enterLabel: 'ಹಾಲ್ ಪ್ರವೇಶಿಸಿ',
    guidesLabel: 'ಮಾರ್ಗದರ್ಶಕರನ್ನು ಭೇಟಿ ಮಾಡಿ',
  },
  {
    code: 'sa',
    nativeName: 'संस्कृतम्',
    englishName: 'Sanskrit',
    greeting: 'नमस्ते स्वागतं च',
    subtitle:
      'लिवरमोर शिव-विष्णु मन्दिरस्य हिन्दू-परम्परा-मण्डपे स्वागतम्। आचार्यैः सह संवादं कुरुत, श्लोकान् शृणुत, सनातनधर्मं च जानीत।',
    enterLabel: 'मण्डपं प्रविशत',
    guidesLabel: 'आचार्यान् मिलत',
  },
];

const DEFAULT_GUIDES: HeritageGuide[] = [
  {
    id: 'guide-ramanujacharya',
    name: 'Sri Ramanujacharya',
    role: 'Vishishtadvaita Acharya',
    era: '1017 – 1137 CE · Sriperumbudur & Srirangam',
    summary:
      'Expounder of Vishishtadvaita Vedanta, compassionate bhakti, and inclusive temple worship welcoming every seeker.',
    greeting:
      'May divine grace illuminate your path. Ask about bhakti, temple worship, or the harmony of devotion and knowledge.',
  },
  {
    id: 'guide-shankara',
    name: 'Adi Shankaracharya',
    role: 'Advaita Vedanta Preceptor',
    era: '8th Century CE · Kalady',
    summary:
      'Philosopher and poet who unified the Upanishadic teachings of non-duality and composed timeless devotional stotras.',
    greeting:
      'Seek stillness within. Explore the Upanishads, Advaita philosophy, and the sacred unity underlying all creation.',
  },
  {
    id: 'guide-sthapati',
    name: 'Temple Sthapati',
    role: 'Agama Architecture Docent',
    era: 'Shilpa Shastra Tradition',
    summary:
      'Custodian of South Indian temple geometry, explaining the gopuram, mandapa pillars, sanctum proportions, and lamp rituals.',
    greeting:
      'Every carved pillar and brass lamp in this corridor reflects sacred geometry. Ask how a temple is designed from gopuram to sanctum.',
  },
];

const SACRED_VERSES: SacredVerse[] = [
  {
    id: 'verse-asato',
    source: 'Brihadaranyaka Upanishad · 1.3.28',
    devanagari: 'असतो मा सद्गमय । तमसो मा ज्योतिर्गमय । मृत्योर्मा अमृतं गमय ॥',
    transliteration:
      'Asato mā sad-gamaya · Tamaso mā jyotir-gamaya · Mṛtyor-mā amṛtaṁ gamaya',
    translation:
      'Lead us from the unreal to the Real; lead us from darkness into Light; lead us from mortality to Immortality.',
    reflection:
      'Chanted at evening lamp-lighting, this prayer mirrors the walk from the outer gopuram into the lamp-lit sanctum.',
  },
  {
    id: 'verse-vasudhaiva',
    source: 'Maha Upanishad · 6.72',
    devanagari: 'अयं निजः परो वेति गणना लघुचेतसाम् । उदारचरितानां तु वसुधैव कुटुम्बकम् ॥',
    transliteration:
      'Ayaṁ nijaḥ paro veti gaṇanā laghu-cetasām · Udāra-caritānāṁ tu vasudhaiva kuṭumbakam',
    translation:
      '“This one is mine, that one is a stranger” is the reckoning of small minds; for the generous of heart, the entire world is one family.',
    reflection:
      'A foundational ethos of Hindu Heritage Hall, welcoming visitors of every background in shared curiosity and respect.',
  },
  {
    id: 'verse-gita-karma',
    source: 'Bhagavad Gita · 2.47',
    devanagari: 'कर्मण्येवाधिकारस्ते मा फलेषु कदाचन । मा कर्मफलहेतुर्भूर्मा ते सङ्गोऽस्त्वकर्मणि ॥',
    transliteration:
      'Karmaṇy-evādhikāras te mā phaleṣu kadācana · Mā karma-phala-hetur bhūr mā te saṅgo’stv-akarmaṇi',
    translation:
      'You have a right to sincere action alone, never to anxiety over its fruits. Let selfless dedication—not inaction—guide every step.',
    reflection:
      'Spoken on the field of Kurukshetra, reminding seekers that clarity and steadiness come from wholehearted service.',
  },
];

const HERITAGE_STORIES: HeritageStory[] = [
  {
    id: 'story-gopuram',
    title: 'From Rajagopuram to Garbhagriha',
    tradition: 'Agama Temple Architecture',
    summary:
      'Walking through a traditional temple mirrors an inward pilgrimage: from the towering sculpted gateway under the evening sky, down the rhythmic stone-pillared mandapa lit by brass deepams, to the quiet threshold of the inner sanctum.',
    highlights: [
      'Pillared stone corridors cool the air and slow each footstep into contemplation.',
      'Pairs of standing brass lamps cast warm light across carved sandstone relief.',
      'The sanctum sits aligned on a single sacred axis from the entrance threshold.',
    ],
  },
  {
    id: 'story-livermore',
    title: 'Livermore Shiva-Vishnu Temple Heritage',
    tradition: 'Community & Living Sanctuary',
    summary:
      'Founded by the Hindu Community and Cultural Center in Livermore, California, the temple unites Shaiva and Vaishnava traditions under one sacred campus, nurturing youth education, music, and cultural dialogue.',
    highlights: [
      'Hand-carved shrines crafted by traditional sthapatis from India.',
      'Year-round celebration of Mahashivaratri, Rama Navami, Navaratri, and Deepavali.',
      'Bharat Heritage Live brings interactive hologram storytelling to temple visitors.',
    ],
  },
  {
    id: 'story-deepam',
    title: 'The Meaning of the Brass Oil Lamp',
    tradition: 'Sandhya Deepam Ritual',
    summary:
      'As dusk settles into night, lighting the oil lamp symbolizes the steady flame of wisdom dispelling inner darkness—oil representing habits refined through awareness, and the golden flame pointing steadily upward.',
    highlights: [
      'Five wicks represent harmony across the five elements of nature.',
      'Evening twilight (Sandhya) marks the quiet transition between work and reflection.',
    ],
  },
];

const SANCTUM_PROMPTS = [
  'Tell me about the architecture of the Livermore Shiva-Vishnu Temple.',
  'What is the significance of lighting a brass lamp at dusk?',
  'Explain the teaching of Vasudhaiva Kutumbakam.',
  'How do bhakti and seva work together in daily life?',
];

const STATION_NAV: Array<{ id: TempleStation; label: string; icon: TempleIconName }> = [
  { id: 'gate', label: 'Entrance', icon: 'gate' },
  { id: 'languages', label: 'Languages', icon: 'languages' },
  { id: 'guides', label: 'Guides', icon: 'guides' },
  { id: 'verses', label: 'Verses', icon: 'verses' },
  { id: 'stories', label: 'Stories', icon: 'stories' },
  { id: 'sanctum', label: 'Sanctum', icon: 'sanctum' },
];

interface SyncMessage {
  station: TempleStation;
  langCode: string;
  guideId: string;
  verseIdx: number;
  storyIdx: number;
  activePrompt: string;
}

export const BharatHeritageLiveView: React.FC<BharatHeritageLiveViewProps> = ({
  mode,
  characters,
  isPreview = false,
  onExitPreview,
  onSwitchMode,
}) => {
  const [station, setStation] = useState<TempleStation>('gate');
  const [langCode, setLangCode] = useState<string>('en');
  const [selectedGuideId, setSelectedGuideId] = useState<string>(DEFAULT_GUIDES[0].id);
  const [verseIdx, setVerseIdx] = useState<number>(0);
  const [storyIdx, setStoryIdx] = useState<number>(0);
  const [activePrompt, setActivePrompt] = useState<string>('');
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  const channelRef = useRef<BroadcastChannel | null>(null);
  const idleTimerRef = useRef<number | null>(null);

  const guides = useMemo<HeritageGuide[]>(() => {
    const studioGuides: HeritageGuide[] = (characters || [])
      .filter((c) => !c.archived && c.name)
      .slice(0, 6)
      .map((c) => ({
        id: c.charId,
        name: c.name,
        role: c.honorificRole || 'Heritage Guide',
        era: 'Livermore Shiva-Vishnu Temple Canonical Guide',
        summary: c.visualDescription || c.demeanorRules || 'Approved Hindu Heritage Hall hologram docent.',
        greeting: `Namaste. I am ${c.name}. Welcome to the Hindu Heritage Hall at Livermore Shiva-Vishnu Temple.`,
        imageUrl: c.imageUrl,
      }));
    return studioGuides.length > 0 ? studioGuides : DEFAULT_GUIDES;
  }, [characters]);

  useEffect(() => {
    if (!guides.some((g) => g.id === selectedGuideId) && guides[0]) {
      setSelectedGuideId(guides[0].id);
    }
  }, [guides, selectedGuideId]);

  const currentLang = useMemo(
    () => LANGUAGES.find((l) => l.code === langCode) || LANGUAGES[0],
    [langCode]
  );
  const currentGuide = useMemo(
    () => guides.find((g) => g.id === selectedGuideId) || guides[0],
    [guides, selectedGuideId]
  );
  const currentVerse = SACRED_VERSES[verseIdx] || SACRED_VERSES[0];
  const currentStory = HERITAGE_STORIES[storyIdx] || HERITAGE_STORIES[0];

  const broadcastState = useCallback((next: Partial<SyncMessage>) => {
    if (!channelRef.current) return;
    try {
      channelRef.current.postMessage({
        station: next.station ?? station,
        langCode: next.langCode ?? langCode,
        guideId: next.guideId ?? selectedGuideId,
        verseIdx: next.verseIdx ?? verseIdx,
        storyIdx: next.storyIdx ?? storyIdx,
        activePrompt: next.activePrompt ?? activePrompt,
      } satisfies SyncMessage);
    } catch {
      // Ignore closed channel
    }
  }, [activePrompt, langCode, selectedGuideId, station, storyIdx, verseIdx]);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
    channelRef.current = ch;
    ch.onmessage = (ev: MessageEvent<Partial<SyncMessage>>) => {
      const data = ev.data;
      if (!data) return;
      if (data.station) setStation(data.station);
      if (data.langCode) setLangCode(data.langCode);
      if (data.guideId) setSelectedGuideId(data.guideId);
      if (typeof data.verseIdx === 'number') setVerseIdx(data.verseIdx);
      if (typeof data.storyIdx === 'number') setStoryIdx(data.storyIdx);
      if (typeof data.activePrompt === 'string') setActivePrompt(data.activePrompt);
    };
    return () => {
      ch.close();
      channelRef.current = null;
    };
  }, []);

  const navigateStation = useCallback(
    (nextStation: TempleStation) => {
      setStation(nextStation);
      broadcastState({ station: nextStation });
    },
    [broadcastState]
  );

  // Return to the evening entrance gate automatically after inactivity on physical kiosks
  useEffect(() => {
    if (mode !== 'kiosk' || station === 'gate') return;
    const resetTimer = () => {
      if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = window.setTimeout(() => {
        navigateStation('gate');
      }, IDLE_RETURN_MS);
    };
    resetTimer();
    window.addEventListener('pointerdown', resetTimer, { passive: true });
    window.addEventListener('keydown', resetTimer, { passive: true });
    return () => {
      if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current);
      window.removeEventListener('pointerdown', resetTimer);
      window.removeEventListener('keydown', resetTimer);
    };
  }, [mode, navigateStation, station]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen denial
    }
  };

  const isGate = station === 'gate';

  return (
    <div
      className={`liquid-studio-root relative min-h-screen flex flex-col text-stone-100 select-none ${
        mode === 'hologram' ? 'bhl-hologram-mode' : 'bhl-kiosk-mode'
      }`}
    >
      <TempleBackdrop station={station} pace={isGate || mode === 'hologram' ? 'full' : 'gentle'} />

      {/* Top header matching Studio evening temple header & Sign Out translucent button */}
      <header className="temple-header">
        {isGate ? (
          <span />
        ) : (
          <button
            type="button"
            onClick={() => navigateStation('gate')}
            className="temple-wordmark"
          >
            Bharat Heritage Live
          </button>
        )}

        <div className="flex items-center gap-2.5 ml-auto">
          {isPreview && onSwitchMode && (
            <button
              type="button"
              onClick={() => onSwitchMode(mode === 'kiosk' ? 'hologram' : 'kiosk')}
              className="temple-header-action"
            >
              <Monitor className="w-4 h-4" />
              <span>{mode === 'kiosk' ? 'Hologram View' : 'Kiosk View'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            className="temple-header-action"
            aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            <span>{isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}</span>
          </button>
          {isPreview && onExitPreview && (
            <button
              type="button"
              onClick={onExitPreview}
              className="temple-header-action"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Studio</span>
            </button>
          )}
        </div>
      </header>

      {/* Main viewport stage */}
      <main
        key={`${mode}-${station}`}
        className={`temple-page flex-1 w-full mx-auto px-4 sm:px-6 lg:px-10 ${
          mode === 'kiosk' ? 'has-nav max-w-[1480px]' : 'max-w-[1080px] flex flex-col justify-center'
        }`}
      >
        {mode === 'hologram' ? (
          /* Hologram cabinet display: full-bleed evening 3D temple & calm guide presence */
          <section className="temple-gate">
            <div className="gate-heading">
              <span lang="sa" className="gate-om gilded" aria-hidden="true">
                ॐ
              </span>
              <h1>
                {station === 'gate'
                  ? 'Bharat Heritage Live'
                  : station === 'guides' || station === 'sanctum'
                    ? currentGuide.name
                    : station === 'verses'
                      ? currentVerse.source
                      : station === 'stories'
                        ? currentStory.title
                        : currentLang.greeting}
              </h1>
              <p>
                {station === 'gate'
                  ? currentLang.subtitle
                  : station === 'guides' || station === 'sanctum'
                    ? activePrompt
                      ? `Reflecting on: “${activePrompt}”`
                      : currentGuide.greeting
                    : station === 'verses'
                      ? currentVerse.translation
                      : station === 'stories'
                        ? currentStory.summary
                        : `Selected Language: ${currentLang.nativeName}`}
              </p>
            </div>

            {station === 'verses' && (
              <div className="liquid-glass p-6 sm:p-8 max-w-2xl space-y-3">
                <p
                  lang="sa"
                  className="text-2xl sm:text-3xl leading-relaxed text-amber-100"
                  style={{ fontFamily: 'var(--temple-script)' }}
                >
                  {currentVerse.devanagari}
                </p>
                <p className="text-sm text-stone-300 italic">{currentVerse.transliteration}</p>
              </div>
            )}

            <div className="gate-actions">
              {STATION_NAV.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateStation(item.id)}
                  className={`temple-button ${station === item.id ? 'is-gold' : ''}`}
                >
                  <TempleIcon name={item.icon} />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </section>
        ) : station === 'gate' ? (
          /* Kiosk Entrance — identical layout, evening temple, gilded Om, and translucent glass buttons */
          <section className="temple-gate">
            <div className="gate-heading">
              <span lang="sa" className="gate-om gilded" aria-hidden="true">
                ॐ
              </span>
              <h1>Bharat Heritage Live</h1>
              <p>{currentLang.subtitle}</p>
            </div>
            <div className="gate-actions">
              <button
                type="button"
                onClick={() => navigateStation('languages')}
                className="temple-button is-gold"
              >
                <span>{currentLang.enterLabel}</span>
              </button>
              <button
                type="button"
                onClick={() => navigateStation('guides')}
                className="temple-button"
              >
                <span>{currentLang.guidesLabel}</span>
              </button>
            </div>
          </section>
        ) : station === 'languages' ? (
          <section className="py-6 sm:py-10 space-y-8 max-w-5xl mx-auto">
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-[0.22em] text-amber-300/85">
                Livermore Shiva-Vishnu Temple
              </p>
              <h1 className="text-3xl sm:text-5xl text-stone-50">Choose Your Language</h1>
              <p className="text-sm sm:text-base text-stone-300 max-w-2xl leading-relaxed">
                Select a preferred language for the kiosk and hologram guide conversation.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {LANGUAGES.map((lang) => {
                const selected = lang.code === langCode;
                return (
                  <button
                    key={lang.code}
                    type="button"
                    onClick={() => {
                      setLangCode(lang.code);
                      broadcastState({ langCode: lang.code });
                    }}
                    className={`text-left p-6 rounded-2xl transition-all cursor-pointer ${
                      selected
                        ? 'temple-button is-gold !min-h-0 !justify-start !items-start flex-col !gap-2'
                        : 'temple-button !min-h-0 !justify-start !items-start flex-col !gap-2'
                    }`}
                  >
                    <span
                      className="text-2xl sm:text-3xl text-amber-100"
                      style={{ fontFamily: 'var(--temple-script)' }}
                    >
                      {lang.nativeName}
                    </span>
                    <span className="text-sm text-stone-300">{lang.englishName}</span>
                    <span className="text-xs text-amber-200/80 pt-1">{lang.greeting}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap gap-3 pt-2">
              <button
                type="button"
                onClick={() => navigateStation('guides')}
                className="temple-button is-gold"
              >
                <span>Continue to Guides</span>
              </button>
              <button
                type="button"
                onClick={() => navigateStation('gate')}
                className="temple-button"
              >
                <span>Return to Entrance</span>
              </button>
            </div>
          </section>
        ) : station === 'guides' ? (
          <section className="py-6 sm:py-10 space-y-8 max-w-5xl mx-auto">
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-[0.22em] text-amber-300/85">
                Hologram Docents
              </p>
              <h1 className="text-3xl sm:text-5xl text-stone-50">Meet the Heritage Guides</h1>
              <p className="text-sm sm:text-base text-stone-300 max-w-2xl leading-relaxed">
                Choose a guide to converse with inside the evening temple sanctum.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
              {guides.map((guide) => {
                const isSelected = guide.id === currentGuide.id;
                return (
                  <article
                    key={guide.id}
                    className={`liquid-glass p-6 flex flex-col justify-between gap-5 ${
                      isSelected ? 'ring-1 ring-amber-300/70' : ''
                    }`}
                  >
                    <div className="space-y-4">
                      {guide.imageUrl ? (
                        <div className="w-full aspect-[4/3] rounded-xl overflow-hidden bg-white/95 border border-amber-200/25 flex items-center justify-center">
                          <img
                            src={guide.imageUrl}
                            alt={guide.name}
                            className="w-full h-full object-contain"
                          />
                        </div>
                      ) : (
                        <div className="w-12 h-12 liquid-icon-well flex items-center justify-center">
                          <TempleIcon name="guides" />
                        </div>
                      )}

                      <div className="space-y-1">
                        <h2 className="text-2xl text-amber-100">{guide.name}</h2>
                        <p className="text-xs uppercase tracking-wider text-amber-300/85">
                          {guide.role}
                        </p>
                        <p className="text-xs text-stone-400">{guide.era}</p>
                      </div>

                      <p className="text-sm text-stone-300 leading-relaxed">{guide.summary}</p>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setSelectedGuideId(guide.id);
                        broadcastState({ guideId: guide.id, station: 'sanctum' });
                        setStation('sanctum');
                      }}
                      className={`temple-button !min-h-[48px] !py-2.5 !px-5 w-full ${
                        isSelected ? 'is-gold' : ''
                      }`}
                    >
                      <span>{isSelected ? 'Enter Sanctum with Guide' : 'Select Guide'}</span>
                    </button>
                  </article>
                );
              })}
            </div>
          </section>
        ) : station === 'verses' ? (
          <section className="py-6 sm:py-10 space-y-8 max-w-4xl mx-auto">
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-[0.22em] text-amber-300/85">
                Timeless Chants
              </p>
              <h1 className="text-3xl sm:text-5xl text-stone-50">Sacred Verses</h1>
            </div>

            <article className="liquid-glass p-7 sm:p-10 space-y-6">
              <p className="text-xs uppercase tracking-[0.2em] text-amber-300">
                {currentVerse.source}
              </p>
              <p
                lang="sa"
                className="text-2xl sm:text-4xl leading-relaxed text-amber-100"
                style={{ fontFamily: 'var(--temple-script)' }}
              >
                {currentVerse.devanagari}
              </p>
              <p className="text-sm sm:text-base text-stone-300 italic leading-relaxed">
                {currentVerse.transliteration}
              </p>
              <div className="h-px bg-amber-300/20" />
              <p className="text-lg sm:text-xl text-stone-100 leading-relaxed font-serif">
                “{currentVerse.translation}”
              </p>
              <p className="text-sm text-stone-300 leading-relaxed">{currentVerse.reflection}</p>
            </article>

            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    const next = (verseIdx - 1 + SACRED_VERSES.length) % SACRED_VERSES.length;
                    setVerseIdx(next);
                    broadcastState({ verseIdx: next });
                  }}
                  className="temple-button !min-h-[50px] !px-5"
                >
                  <ChevronLeft className="w-5 h-5" />
                  <span>Previous Verse</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = (verseIdx + 1) % SACRED_VERSES.length;
                    setVerseIdx(next);
                    broadcastState({ verseIdx: next });
                  }}
                  className="temple-button is-gold !min-h-[50px] !px-5"
                >
                  <span>Next Verse</span>
                  <ChevronRight className="w-5 h-5" />
                </button>
              </div>
              <span className="text-sm text-stone-300 tabular-nums">
                {verseIdx + 1} / {SACRED_VERSES.length}
              </span>
            </div>
          </section>
        ) : station === 'stories' ? (
          <section className="py-6 sm:py-10 space-y-8 max-w-5xl mx-auto">
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-[0.22em] text-amber-300/85">
                Living Traditions
              </p>
              <h1 className="text-3xl sm:text-5xl text-stone-50">Heritage Stories</h1>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
              <div className="space-y-3">
                {HERITAGE_STORIES.map((story, idx) => (
                  <button
                    key={story.id}
                    type="button"
                    onClick={() => {
                      setStoryIdx(idx);
                      broadcastState({ storyIdx: idx });
                    }}
                    className={`w-full text-left temple-button !min-h-0 !p-5 !justify-start !items-start flex-col !gap-1 ${
                      idx === storyIdx ? 'is-gold' : ''
                    }`}
                  >
                    <span className="text-xs uppercase tracking-wider text-amber-300/85">
                      {story.tradition}
                    </span>
                    <span className="text-lg text-stone-50">{story.title}</span>
                  </button>
                ))}
              </div>

              <article className="lg:col-span-2 liquid-glass p-7 sm:p-9 space-y-5">
                <div className="space-y-1.5">
                  <p className="text-xs uppercase tracking-[0.2em] text-amber-300">
                    {currentStory.tradition}
                  </p>
                  <h2 className="text-2xl sm:text-3xl text-amber-100">{currentStory.title}</h2>
                </div>
                <p className="text-base text-stone-200 leading-relaxed">{currentStory.summary}</p>
                <div className="space-y-2.5 pt-2">
                  {currentStory.highlights.map((item) => (
                    <div
                      key={item}
                      className="liquid-glass-warm px-4 py-3 text-sm text-stone-200 leading-relaxed"
                    >
                      {item}
                    </div>
                  ))}
                </div>
              </article>
            </div>
          </section>
        ) : (
          /* Sanctum station */
          <section className="py-6 sm:py-10 space-y-8 max-w-4xl mx-auto">
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-[0.22em] text-amber-300/85">
                Inner Sanctum · {currentLang.nativeName}
              </p>
              <h1 className="text-3xl sm:text-5xl text-stone-50">{currentGuide.name}</h1>
              <p className="text-base text-stone-300 max-w-2xl leading-relaxed">
                {currentGuide.greeting}
              </p>
            </div>

            <div className="liquid-glass p-6 sm:p-8 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <p className="text-xs uppercase tracking-wider text-amber-300/85">
                    Voice & Touch Inquiry
                  </p>
                  <p className="text-sm text-stone-300">
                    Tap a question below or speak directly toward the hologram cabinet.
                  </p>
                </div>
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      const nextPrompt =
                        activePrompt || SANCTUM_PROMPTS[0];
                      setActivePrompt(nextPrompt);
                      broadcastState({ activePrompt: nextPrompt });
                    }}
                    className="temple-button is-gold !min-h-[48px] !px-5"
                  >
                    <Mic className="w-4 h-4" />
                    <span>Speak to Guide</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => navigateStation('guides')}
                    className="temple-button !min-h-[48px] !px-5"
                  >
                    <Volume2 className="w-4 h-4" />
                    <span>Change Guide</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {SANCTUM_PROMPTS.map((prompt) => {
                  const chosen = activePrompt === prompt;
                  return (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => {
                        setActivePrompt(prompt);
                        broadcastState({ activePrompt: prompt });
                      }}
                      className={`text-left temple-button !min-h-0 !p-4 !justify-start ${
                        chosen ? 'is-gold' : ''
                      }`}
                    >
                      <Sparkles className="w-4 h-4 shrink-0 text-amber-300" />
                      <span className="text-sm leading-snug">{prompt}</span>
                    </button>
                  );
                })}
              </div>

              {activePrompt && (
                <div className="liquid-glass-warm p-4 text-sm text-amber-100 leading-relaxed">
                  Selected question for {currentGuide.name}: “{activePrompt}”
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {/* Bottom rectangular translucent temple navigation tabs (exact Studio nav-arch match) */}
      {mode === 'kiosk' && (
        <nav className="temple-nav" aria-label="Bharat Heritage Live stations">
          <div className="temple-nav-row">
            {STATION_NAV.map((item) => (
              <button
                key={item.id}
                type="button"
                className="nav-arch"
                aria-current={station === item.id ? 'page' : undefined}
                onClick={() => navigateStation(item.id)}
              >
                <TempleIcon name={item.icon} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </nav>
      )}
    </div>
  );
};

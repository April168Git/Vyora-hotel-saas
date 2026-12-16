/**
 * "Buddy", the bellhop mascot: a single-line doodle face on a pastel circle, wearing a little cap.
 * Its mood carries meaning (busy hotel = happy, nothing here yet = sleepy), so it is never just decoration.
 */
export type Mood = 'happy' | 'calm' | 'sleepy' | 'wow';
const TONES = { pink: '#FDB0E3', mint: '#82F5CB', sky: '#98E2F5', butter: '#FFE69B', lilac: '#D7C9FF' };

const FACES: Record<Mood, string> = {
  happy: 'M70 96c0-6 10-6 10 0M120 96c0-6 10-6 10 0M78 124c10 14 34 14 44 0',
  calm: 'M68 98c4 5 10 5 14 0M118 98c4 5 10 5 14 0M86 126c8 5 20 5 28 0',
  sleepy: 'M68 100c4-4 10-4 14 0M118 100c4-4 10-4 14 0M94 128h12M150 58l10 0-10 12h10M164 40l7 0-7 8h7',
  wow: 'M75 98m-5 0a5 5 0 1 0 10 0a5 5 0 1 0-10 0M125 98m-5 0a5 5 0 1 0 10 0a5 5 0 1 0-10 0M100 128m-8 0a8 9 0 1 0 16 0a8 9 0 1 0-16 0',
};

export function Buddy({ mood = 'happy', tone = 'pink', size = 96, label }: {
  mood?: Mood; tone?: keyof typeof TONES; size?: number; label?: string;
}) {
  return (
    <svg className="buddy" width={size} height={size} viewBox="0 0 200 200" role={label ? 'img' : undefined}
      aria-label={label} aria-hidden={label ? undefined : true}>
      <circle cx="100" cy="112" r="78" fill={TONES[tone]} />
      {/* cap */}
      <path d="M72 44c0-10 56-10 56 0v14c-18 4-38 4-56 0z" fill="#1C1C1C" />
      <path d="M64 60c22 6 50 6 72 0" fill="none" stroke="#1C1C1C" strokeWidth="5" strokeLinecap="round" />
      <circle cx="100" cy="30" r="5" fill="#1C1C1C" />
      {/* cheeks */}
      {mood !== 'wow' && <><ellipse cx="62" cy="116" rx="9" ry="5" fill="#fff" opacity=".55" /><ellipse cx="138" cy="116" rx="9" ry="5" fill="#fff" opacity=".55" /></>}
      <path d={FACES[mood]} fill="none" stroke="#1C1C1C" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

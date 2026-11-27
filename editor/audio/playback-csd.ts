export const PLAYBACK_PCM_FILE = "lpcs-playback.pcm";

const instrument17Pattern = /^\s*i\s+17(?:\.\d+)?(?:\s|$)/m;
const orchestraInstrumentDeclarations = /^[ \t]*instr[ \t]+([^;\r\n]+)/gmi;
const csdTagPattern =
  /<\/?(?:CsoundSynthesizer|CsOptions|CsInstruments|CsScore)\s*>/i;

export function createPlaybackCsd(score: string, orchestra: string) {
  const cleanScore = score.trim();
  const cleanOrchestra = orchestra.trim();

  if (!cleanScore) {
    throw new Error("The LilyPond Csound score is empty.");
  }
  if (csdTagPattern.test(cleanScore)) {
    throw new Error("The LilyPond output must be a Csound score, not a CSD file.");
  }
  if (!instrument17Pattern.test(cleanScore)) {
    throw new Error(
      "The score has no instrument 17 events. Set adapter-instrument to 17 in \\csoundExportOptions.",
    );
  }
  if (!cleanOrchestra) {
    throw new Error("The Csound orchestra is empty.");
  }
  if (csdTagPattern.test(cleanOrchestra)) {
    throw new Error("The Csound orchestra must be orchestra text, not a CSD file.");
  }
  const hasInstrument17 = [...cleanOrchestra.matchAll(orchestraInstrumentDeclarations)]
    .some(([, declaration]) =>
      declaration.split(",").some((id) => /^0*17$/.test(id.trim()))
    );
  if (!hasInstrument17) {
    throw new Error(
      "The Csound orchestra must define instrument 17 for LPCS events.",
    );
  }

  return `<CsoundSynthesizer>
<CsOptions>
-d -m128 -h -s -o${PLAYBACK_PCM_FILE}
</CsOptions>
<CsInstruments>
${cleanOrchestra}
</CsInstruments>
<CsScore>
${cleanScore}
</CsScore>
</CsoundSynthesizer>
`;
}

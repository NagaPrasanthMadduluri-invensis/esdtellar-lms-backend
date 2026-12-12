/**
 * H5P exported as SCORM (v2 docs/ai-tutor/08 "Per tool"). Pure apart from the
 * budgeted file reads; no package code runs.
 *
 * The content is `h5p.json` (main library, title) + `content/content.json`
 * (params), or the same inlined in the launch page as
 * `H5PIntegration = {…, contents: {"cid-1": {library, jsonContent: "…"}}}`
 * (Lumi and similar exporters) — the object literal is cut out by a scanner
 * and JSON-parsed, never run.
 *
 * Units: Course Presentation → one per slide; Interactive Book → one per
 * chapter (page); anything else → one page for the whole content.
 * Readable libraries: AdvancedText/Text, Accordion (panel titles + content),
 * Dialogcards (front and back), Column (its children), Image (alt), Table,
 * Link, Summary-free text holders. Question libraries (MultiChoice,
 * SingleChoiceSet, TrueFalse, Blanks, DragText, DragQuestion, MarkTheWords,
 * QuestionSet, Summary, Essay, ArithmeticQuiz, …) — whose answers can sit
 * *inside* the text — are dropped whole and counted per question, as is any
 * params object holding an answer key. Unknown libraries are skipped and
 * reported, never guessed at.
 */
import { snippetText, type VisibleBlock } from '../html-visible';
import { objectLiteralAfter, parseJson } from '../js-literal';
import { dirOf, joinPath } from '../package-files';
import { holdsAnswerKey, isAnswerKeyObject } from '../scorm-quarantine';
import type { ReaderContext, ReaderOutput, ScormUnit } from '../scorm.types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** "H5P.MultiChoice 1.16" → "H5P.MultiChoice". */
const libName = (lib: unknown) => (typeof lib === 'string' ? lib.trim().split(/\s+/)[0] : '');

const QUESTION_LIBS = new Set([
  'H5P.MultiChoice', 'H5P.SingleChoiceSet', 'H5P.TrueFalse', 'H5P.Blanks', 'H5P.DragText', 'H5P.DragQuestion',
  'H5P.MarkTheWords', 'H5P.QuestionSet', 'H5P.Summary', 'H5P.Essay', 'H5P.ArithmeticQuiz', 'H5P.ImageHotspotQuestion',
  'H5P.ImageMultipleHotspotQuestion', 'H5P.ImagePair', 'H5P.ImageSequencing', 'H5P.SpeakTheWords',
  'H5P.SpeakTheWordsSet', 'H5P.Flashcards', 'H5P.Crossword', 'H5P.FindTheWords', 'H5P.SortParagraphs',
  'H5P.MultiMediaChoice', 'H5P.FreeTextQuestion', 'H5P.ExportableTextArea', 'H5P.Questionnaire',
  'H5P.SimpleMultiChoice', 'H5P.OpenEndedQuestion', 'H5P.InteractiveVideo', 'H5P.GuessTheAnswer',
  'H5P.AdvancedBlanks', 'H5P.Dictation', 'H5P.ImageChoice', 'H5P.ImageSlider.Question', 'H5P.KewArCode', 'H5P.Memory',
  'H5P.MemoryGame', 'H5P.PersonalityQuiz', 'H5P.BranchingQuestion', 'H5P.DragNDropQuestion', 'H5P.ImageMultipleHotspotQuestion',
]);
/** Libraries that hold other content. */
const CONTAINER_LIBS = new Set(['H5P.Column', 'H5P.Accordion', 'H5P.ImageHotspots', 'H5P.Agamotto']);
/** Libraries with nothing to read (media, shapes, navigation). */
const SILENT_LIBS = new Set(['H5P.Shape', 'H5P.Video', 'H5P.Audio', 'H5P.GoToSlide', 'H5P.ContinuousText.Placeholder', 'H5P.TwitterUserFeed', 'H5P.Nil']);

interface Walk {
  tally: ReaderContext['tally'];
  unknown: Set<string>;
}

function questionCount(lib: string, params: Obj): number {
  if (lib === 'H5P.QuestionSet') return Math.max(1, arr(params.questions).length);
  if (lib === 'H5P.SingleChoiceSet') return Math.max(1, arr(params.choices).length);
  if (lib === 'H5P.Summary') return Math.max(1, arr(params.summaries).length);
  if (lib === 'H5P.Blanks') return Math.max(1, Array.isArray(params.questions) ? params.questions.length : 1);
  return 1;
}

/** Visible blocks of one library instance; questions dropped and counted. */
function contentBlocks(lib: string, params: Obj, w: Walk, depth = 0): VisibleBlock[] {
  if (depth > 20) return [];
  // Containers are checked one level at a time (their children are walked
  // below); everything else is checked deep, so an answer anywhere inside
  // drops the whole item.
  if (QUESTION_LIBS.has(lib) || (CONTAINER_LIBS.has(lib) ? isAnswerKeyObject(params) : holdsAnswerKey(params))) {
    w.tally.questions += questionCount(lib, params);
    return [];
  }
  const html = (v: unknown): VisibleBlock[] => {
    const t = typeof v === 'string' ? snippetText(v) : '';
    return t ? [{ text: t, kind: 'paragraph' }] : [];
  };
  const child = (c: unknown): VisibleBlock[] =>
    isObj(c) && isObj(c.params) ? contentBlocks(libName(c.library), c.params, w, depth + 1) : [];
  switch (lib) {
    case 'H5P.AdvancedText':
    case 'H5P.Text':
    case 'H5P.ContinuousText':
    case 'H5P.Table':
      return html(params.text);
    case 'H5P.Image':
      return str(params.alt) ? [{ text: `[Image: ${str(params.alt)}]`, kind: 'paragraph' }] : [];
    case 'H5P.Link':
      return html(params.title);
    case 'H5P.Column':
      return arr(params.content).flatMap((c) => child(c.content));
    case 'H5P.Accordion':
      return arr(params.panels).flatMap((p) => [...html(p.title), ...child(p.content)]);
    case 'H5P.ImageHotspots':
      // Seen in a published H5P set: hotspots[].header + content[] (Text, Image, Video).
      return arr(params.hotspots).flatMap((h) => [...html(h.header), ...arr(h.content).flatMap(child)]);
    case 'H5P.Agamotto':
      // Image slider: items[].labelText, description and the image's alt text.
      return arr(params.items).flatMap((it) => [...html(it.labelText), ...html(it.description), ...child(it.image)]);
    case 'H5P.Dialogcards': {
      const out: VisibleBlock[] = [...html(params.title), ...html(params.description)];
      for (const d of arr(params.dialogs)) {
        const front = typeof d.text === 'string' ? snippetText(d.text) : '';
        const back = typeof d.answer === 'string' ? snippetText(d.answer) : '';
        if (front || back) out.push({ text: [front, back].filter(Boolean).join(' — '), kind: 'paragraph' });
      }
      return out;
    }
    default:
      if (!SILENT_LIBS.has(lib)) w.unknown.add(lib || 'unnamed');
      return [];
  }
}

interface H5pContent {
  lib: string;
  title: string | null;
  params: Obj;
}

/** h5p.json + content/content.json pairs, then contents inlined in pages. */
async function findContents(ctx: ReaderContext): Promise<H5pContent[]> {
  const { files, sco } = ctx;
  const out: H5pContent[] = [];
  for (const meta of files.files.filter((f) => /(^|\/)h5p\.json$/i.test(f))) {
    const h5p = parseJson(await files.text(meta, 'data'));
    const contentPath = files.resolve(joinPath(dirOf(meta), 'content/content.json'));
    const params = contentPath ? parseJson(await files.text(contentPath, 'data')) : null;
    if (isObj(h5p) && isObj(params)) out.push({ lib: libName(h5p.mainLibrary), title: str(h5p.title), params });
  }
  if (out.length) return out;
  const pages = [sco.href, ...sco.files].filter((p): p is string => !!p && /\.html?$/i.test(p));
  for (const page of [...new Set(pages)]) {
    if (!files.has(page)) continue;
    const text = await files.text(page);
    const literal = text ? objectLiteralAfter(text, /\bH5PIntegration\s*=\s*/) : null;
    const integration = parseJson(literal);
    const contents = isObj(integration) && isObj(integration.contents) ? integration.contents : null;
    if (!contents) continue;
    for (const c of Object.values(contents).filter(isObj)) {
      const params = typeof c.jsonContent === 'string' ? parseJson(c.jsonContent) : c.jsonContent;
      if (isObj(params)) out.push({ lib: libName(c.library), title: str(c.title) ?? (isObj(c.metadata) ? str(c.metadata.title) : null), params });
    }
    if (out.length) break;
  }
  return out;
}

export async function readH5p(ctx: ReaderContext): Promise<ReaderOutput> {
  const { sco, tally } = ctx;
  const contents = await findContents(ctx);
  if (!contents.length) return { found: false, units: [], partialReasons: [] };
  const w: Walk = { tally, unknown: new Set() };
  const units: ScormUnit[] = [];
  const unit = (kind: 'slide' | 'page', index: number, title: string | null, blocks: VisibleBlock[]): ScormUnit => ({
    scoId: sco.scoId, scoTitle: sco.title, kind, index, title, blocks,
  });

  for (const c of contents) {
    if (c.lib === 'H5P.CoursePresentation') {
      const pres = isObj(c.params.presentation) ? c.params.presentation : {};
      arr(pres.slides).forEach((s, i) => {
        const blocks = arr(s.elements).flatMap((e) => (isObj(e.action) && isObj(e.action.params) ? contentBlocks(libName(e.action.library), e.action.params, w) : []));
        const keyword = arr(s.keywords)[0];
        const title = (keyword && str(keyword.main)) ?? null;
        units.push(unit('slide', i + 1, title ? snippetText(title) : null, blocks));
      });
    } else if (c.lib === 'H5P.InteractiveBook') {
      arr(c.params.chapters).forEach((ch, i) => {
        const params = isObj(ch.params) ? ch.params : {};
        const title = (isObj(ch.metadata) ? str(ch.metadata.title) : null) ?? str(params.title);
        units.push(unit('page', i + 1, title, contentBlocks(libName(ch.library) || 'H5P.Column', params, w)));
      });
    } else {
      const blocks = contentBlocks(c.lib, c.params, w);
      // A lone question-type content was counted; it is not a page of the course.
      if (QUESTION_LIBS.has(c.lib)) continue;
      units.push(unit('page', units.length + 1, c.title, blocks));
    }
  }
  const partialReasons = w.unknown.size
    ? [`Some H5P parts are of a kind the tutor can't read yet (${[...w.unknown].sort().slice(0, 5).join(', ')}).`]
    : [];
  return { found: true, units, partialReasons };
}

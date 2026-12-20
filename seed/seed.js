/**
 * seed.js — Populate Firebase emulator with mock data
 *
 * Run WHILE the emulator is running:
 *   npm run seed
 *
 * Creates:
 *  - 2 courses
 *  - 10 exams (5 per course) with Hebrew questions + subject tags
 *  - users
 *  - 3 users (Firestore)
 *  - 3 Auth accounts (via emulator REST API)
 */

const fs   = require('fs');
const path = require('path');
const admin = require('firebase-admin');

const FIRESTORE_HOST = 'localhost';
const FIRESTORE_PORT = 8080;
const AUTH_PORT      = 9099;
const PROJECT_ID     = 'eaxmbank';

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || `${FIRESTORE_HOST}:${FIRESTORE_PORT}`;
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || `${FIRESTORE_HOST}:${AUTH_PORT}`;

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}

const db = admin.firestore();
const auth = admin.auth();

// ── Helpers ────────────────────────────────────────────────────────────────

async function setDoc(collection, docId, data) {
  await db.collection(collection).doc(docId).set(data);
}

async function createAuthUser(email, password, displayName) {
  const user = await auth.createUser({ email, password, displayName });
  return user.uid;
}

async function clearCollection(collection) {
  const docs = await db.collection(collection).listDocuments();
  for (const doc of docs) {
    await doc.delete();
  }
}

async function clearAllAuthUsers() {
  let nextPageToken = undefined;
  do {
    const result = await auth.listUsers(1000, nextPageToken);
    const uids = result.users.map(user => user.uid);
    if (uids.length) {
      await auth.deleteUsers(uids);
    }
    nextPageToken = result.pageToken;
  } while (nextPageToken);
}

async function createDoc(collection, data) {
  await db.collection(collection).add(data);
}

// ── Seed Data ──────────────────────────────────────────────────────────────

const COURSES = [
  {
    id: 'calculus',
    name: 'חשבון דיפרנציאלי ואינטגרלי',
    icon: '🧮',
    status: 'published',
    accessSettings: { tier: 'free', freeLimits: { maxVideoOpens: -1, maxSubjectSelections: -1, maxStarredQuestions: -1, maxDoneExams: -1 }, freeAllowedSubjects: [] },
  },
  {
    id: 'datastructs',
    name: 'מבני נתונים ואלגוריתמים',
    icon: '💻',
    status: 'published',
    accessSettings: { tier: 'premium', freeLimits: { maxVideoOpens: 1, maxSubjectSelections: 1, maxStarredQuestions: 3, maxDoneExams: 3 }, freeAllowedSubjects: ['סיבוכיות'] },
  },
];

const EXAMS = [
  // ── חשבון דיפרנציאלי ──────────────────────────────────────────────────
  {
    id: 'calc-2023-a-a',
    courseId: 'calculus',
    title: 'חשבון דיפרנציאלי ואינטגרלי — 2023 סמסטר א מועד א',
    year: 2023, semester: 'א', moed: 'א',
    lecturers: ['פרופ\' יצחק שפירא'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'חשבו את הנגזרת של הפונקציות הבאות', subject: 'נגזרות', isBonus: false,
        subs: [
          { id: 'q1a', label: 'א', text: 'f(x) = x³ − 5x² + 3x − 7', subject: 'נגזרת פולינום' },
          { id: 'q1b', label: 'ב', text: 'g(x) = sin(x²) · eˣ', subject: 'שרשרת ומכפלה' },
          { id: 'q1c', label: 'ג', text: 'h(x) = ln(x² + 1) / x', subject: 'מנה ולוגים' },
        ]
      },
      {
        id: 'q2', text: 'חשבו את האינטגרלים הבאים', subject: 'אינטגרלים', isBonus: false,
        subs: [
          { id: 'q2a', label: 'א', text: '∫(2x³ − 4x + 1)dx', subject: 'אינטגרל פולינום' },
          { id: 'q2b', label: 'ב', text: '∫sin(x)·cos(x)dx', subject: 'אינטגרל טריגונומטרי' },
        ]
      },
      {
        id: 'q3', text: 'מצאו את נקודות הקיצון של f(x) = x⁴ − 8x² + 3 וסווגו אותן', subject: 'קיצון', isBonus: false,
        subs: []
      },
    ]
  },
  {
    id: 'calc-2023-a-b',
    courseId: 'calculus',
    title: 'חשבון דיפרנציאלי ואינטגרלי — 2023 סמסטר א מועד ב',
    year: 2023, semester: 'א', moed: 'ב',
    lecturers: ['פרופ\' יצחק שפירא'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'חשבו את הגבולות הבאים', subject: 'גבולות', isBonus: false,
        subs: [
          { id: 'q1a', label: 'א', text: 'lim(x→0) sin(3x)/x' },
          { id: 'q1b', label: 'ב', text: 'lim(x→∞) (x² + 2x) / (3x² − 1)' },
        ]
      },
      {
        id: 'q2', text: 'השתמשו בכלל לופיטל: lim(x→0) (eˣ − 1 − x) / x²', subject: 'לופיטל', isBonus: false,
        subs: []
      },
      {
        id: 'q3', text: 'חשבו את האינטגרל המסוים: ∫₀¹ x·eˣ dx', subject: 'אינטגרלים', isBonus: false,
        subs: []
      },
      {
        id: 'q4', text: 'בונוס: הוכיחו כי f(x) = x³ חסומה בקטע [0,1]', subject: 'בונוס', isBonus: true,
        subs: []
      },
    ]
  },
  {
    id: 'calc-2022-b-a',
    courseId: 'calculus',
    title: 'חשבון דיפרנציאלי ואינטגרלי — 2022 סמסטר ב מועד א',
    year: 2022, semester: 'ב', moed: 'א',
    lecturers: ['ד"ר מיכל לוי'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'נתונה f(x) = x² · ln(x) עבור x > 0. מצאו:', subject: 'נגזרות', isBonus: false,
        subs: [
          { id: 'q1a', label: 'א', text: 'את הנגזרת f\'(x)' },
          { id: 'q1b', label: 'ב', text: 'את נקודות הקיצון' },
          { id: 'q1c', label: 'ג', text: 'את תחומי העלייה והירידה' },
        ]
      },
      {
        id: 'q2', text: 'חשבו בחלקים: ∫ x²·sin(x) dx', subject: 'אינטגרלים', isBonus: false,
        subs: []
      },
    ]
  },
  {
    id: 'calc-2022-b-b',
    courseId: 'calculus',
    title: 'חשבון דיפרנציאלי ואינטגרלי — 2022 סמסטר ב מועד ב',
    year: 2022, semester: 'ב', moed: 'ב',
    lecturers: ['ד"ר מיכל לוי'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'הוכיחו מהגדרה: lim(x→2) (3x − 1) = 5', subject: 'גבולות', isBonus: false,
        subs: []
      },
      {
        id: 'q2', text: 'חשבו את הנגזרות:', subject: 'נגזרות', isBonus: false,
        subs: [
          { id: 'q2a', label: 'א', text: 'f(x) = arctan(x²)' },
          { id: 'q2b', label: 'ב', text: 'g(x) = √(x³ + 2x)' },
        ]
      },
    ]
  },
  {
    id: 'calc-2021-a-a',
    courseId: 'calculus',
    title: 'חשבון דיפרנציאלי ואינטגרלי — 2021 סמסטר א מועד א',
    year: 2021, semester: 'א', moed: 'א',
    lecturers: ['פרופ\' אהרון כהן'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'בדקו רציפות בנקודה x=0:', subject: 'רציפות', isBonus: false,
        subs: [
          { id: 'q1a', label: 'א', text: 'f(x) = |x|/x עבור x≠0, f(0)=0' },
          { id: 'q1b', label: 'ב', text: 'g(x) = x·sin(1/x) עבור x≠0, g(0)=0' },
        ]
      },
      {
        id: 'q2', text: 'חשבו: ∫ 1/(x²−1) dx', subject: 'אינטגרלים', isBonus: false,
        subs: []
      },
      {
        id: 'q3', text: 'מצאו משוואת המשיק לגרף f(x) = eˣ בנקודה x=0', subject: 'משיקים', isBonus: false,
        subs: []
      },
    ]
  },

  // ── מבני נתונים ואלגוריתמים ────────────────────────────────────────────
  {
    id: 'ds-2023-a-a',
    courseId: 'datastructs',
    title: 'מבני נתונים ואלגוריתמים — 2023 סמסטר א מועד א',
    year: 2023, semester: 'א', moed: 'א',
    lecturers: ['פרופ\' דן גלעד'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'סיבוכיות:', subject: 'סיבוכיות', isBonus: false,
        subs: [
          { id: 'q1a', label: 'א', text: 'מהי סיבוכיות חיפוש בינארי? נמקו.', subject: 'חיפוש' },
          { id: 'q1b', label: 'ב', text: 'מהי סיבוכיות הזמן הגרוע של מיון בועות?', subject: 'מיון' },
          { id: 'q1c', label: 'ג', text: 'מהי סיבוכיות המרחב של Merge Sort?', subject: 'מיון' },
        ]
      },
      {
        id: 'q2', text: 'BST: הכניסו 5, 3, 7, 1, 4 לעץ ריק ורשמו את סדר In-Order.', subject: 'עצים', isBonus: false,
        subs: []
      },
      {
        id: 'q3', text: 'ממשו תור באמצעות שתי מחסניות. כתבו פסאודו-קוד ל-Enqueue ו-Dequeue.', subject: 'תורים', isBonus: false,
        subs: []
      },
    ]
  },
  {
    id: 'ds-2023-a-b',
    courseId: 'datastructs',
    title: 'מבני נתונים ואלגוריתמים — 2023 סמסטר א מועד ב',
    year: 2023, semester: 'א', moed: 'ב',
    lecturers: ['פרופ\' דן גלעד'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'Heap:', subject: 'ערימות', isBonus: false,
        subs: [
          { id: 'q1a', label: 'א', text: 'הגדירו Max-Heap. מה תכונת הסדר?' },
          { id: 'q1b', label: 'ב', text: 'מהי סיבוכיות הוצאת המקסימום?' },
        ]
      },
      {
        id: 'q2', text: 'תארו BFS והדגימו על גרף עם 5 צמתים.', subject: 'גרפים', isBonus: false,
        subs: []
      },
      {
        id: 'q3', text: 'האם ניתן למיין n מספרים שלמים בסיבוכיות O(n)? תחת אילו תנאים?', subject: 'סיבוכיות', isBonus: false,
        subs: []
      },
    ]
  },
  {
    id: 'ds-2022-b-a',
    courseId: 'datastructs',
    title: 'מבני נתונים ואלגוריתמים — 2022 סמסטר ב מועד א',
    year: 2022, semester: 'ב', moed: 'א',
    lecturers: ['ד"ר רונית אבן'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'רשימה מקושרת:', subject: 'רשימות מקושרות', isBonus: false,
        subs: [
          { id: 'q1a', label: 'א', text: 'כתבו פסאודו-קוד להיפוך רשימה מקושרת בודדת' },
          { id: 'q1b', label: 'ב', text: 'מהי הסיבוכיות?' },
        ]
      },
      {
        id: 'q2', text: 'טבלת גיבוב: הסבירו את עיקרון הפעולה. תארו שתי שיטות לטיפול בהתנגשות.', subject: 'Hashing', isBonus: false,
        subs: []
      },
      {
        id: 'q3', text: 'Memoization: הסבירו את העיקרון ותנו דוגמה.', subject: 'דינמיקה', isBonus: false,
        subs: []
      },
    ]
  },
  {
    id: 'ds-2022-b-b',
    courseId: 'datastructs',
    title: 'מבני נתונים ואלגוריתמים — 2022 סמסטר ב מועד ב',
    year: 2022, semester: 'ב', moed: 'ב',
    lecturers: ['ד"ר רונית אבן'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'הוכיחו כי גובה עץ AVL עם n צמתים הוא O(log n)', subject: 'עצים מאוזנים', isBonus: false,
        subs: []
      },
      {
        id: 'q2', text: 'Merge Sort:', subject: 'מיון', isBonus: false,
        subs: [
          { id: 'q2a', label: 'א', text: 'הסבירו את עיקרון האלגוריתם' },
          { id: 'q2b', label: 'ב', text: 'כתבו את נוסחת הנסיגה וחשבו את הסיבוכיות' },
        ]
      },
    ]
  },
  {
    id: 'ds-2021-a-a',
    courseId: 'datastructs',
    title: 'מבני נתונים ואלגוריתמים — 2021 סמסטר א מועד א',
    year: 2021, semester: 'א', moed: 'א',
    lecturers: ['פרופ\' דן גלעד'],
    pdfUrl: null, status: 'published', createdBy: 'admin@admin.com',
    questions: [
      {
        id: 'q1', text: 'השוו בין Stack ל-Queue: מבנה, פעולות ושימושים.', isBonus: false,
        subs: []
      },
      {
        id: 'q2', text: 'אלגוריתם Dijkstra:', isBonus: false,
        subs: [
          { id: 'q2a', label: 'א', text: 'תארו את האלגוריתם בפסאודו-קוד' },
          { id: 'q2b', label: 'ב', text: 'מהי סיבוכיות הזמן? על מה היא תלויה?' },
          { id: 'q2c', label: 'ג', text: 'האם עובד עם קשתות בעלות משקל שלילי?' },
        ]
      },
    ]
  },
];

const TOPICS_SEED = {
  calculus: [
    { id: 'derivatives',   name: 'נגזרות',              order: 10 },
    { id: 'poly-deriv',    name: 'נגזרת פולינום',        order: 11 },
    { id: 'chain-product', name: 'כלל השרשרת והמכפלה',   order: 12 },
    { id: 'quotient-log',  name: 'מנה ולוגריתמים',       order: 13 },
    { id: 'integrals',     name: 'אינטגרלים',            order: 20 },
    { id: 'limits',        name: 'גבולות',               order: 30 },
    { id: 'lhopital',      name: 'כלל לופיטל',           order: 31 },
    { id: 'extrema',       name: 'נקודות קיצון',         order: 40 },
  ],
  datastructs: [
    { id: 'heaps',        name: 'ערימות',           order: 10 },
    { id: 'graphs',       name: 'גרפים',            order: 20 },
    { id: 'complexity',   name: 'סיבוכיות',         order: 30 },
    { id: 'linked-lists', name: 'רשימות מקושרות',    order: 40 },
    { id: 'hashing',      name: 'טבלאות גיבוב',      order: 50 },
    { id: 'sorting',      name: 'מיון',             order: 60 },
    { id: 'trees',        name: 'עצים מאוזנים',      order: 70 },
  ],
};

// Sample assignments demonstrating BOTH scopes (see docs/topic-categorization-plan.md).
//  - calc q1: clauses test DIFFERENT techniques → independent → clause-level.
//  - calc q3: no clauses → question-level.
//  - ds q1 (ds-2022-b-a): clauses depend on each other → dependent → question-level.
const ASSIGNMENTS_SEED = [
  { courseId: 'calculus', examId: 'calc-2023-a-a', questionId: 'q1', scope: 'clause',
    perClause: [
      { clauseId: 'q1a', topicIds: ['poly-deriv'] },
      { clauseId: 'q1b', topicIds: ['chain-product'] },
      { clauseId: 'q1c', topicIds: ['quotient-log'] },
    ], relatedness: 'independent', confidence: 0.9 },
  { courseId: 'calculus', examId: 'calc-2023-a-a', questionId: 'q3', scope: 'question',
    topicIds: ['extrema'], relatedness: 'single', confidence: 0.95 },
  { courseId: 'datastructs', examId: 'ds-2022-b-a', questionId: 'q1', scope: 'question',
    topicIds: ['linked-lists'], relatedness: 'dependent', confidence: 0.85 },
];

const USERS_SEED = [
  // student1/2 are enrolled in 'calculus' — used to test course-targeted surveys.
  // student3 is NOT enrolled in any course — used to verify they're never gated.
  { email: 'student1@tau.ac.il', password: 'Test1234', displayName: 'סטודנט לדוגמה 1', role: 'student', subscriptionTier: 'free',    savedCourses: ['calculus'] },
  { email: 'student2@tau.ac.il', password: 'Test1234', displayName: 'סטודנט לדוגמה 2', role: 'student', subscriptionTier: 'basic',   savedCourses: ['calculus', 'datastructs'] },
  { email: 'student3@tau.ac.il', password: 'Test1234', displayName: 'סטודנט לדוגמה 3', role: 'student', subscriptionTier: 'premium', savedCourses: [] },
  { email: 'admin@admin.com',    password: 'Test1234', displayName: 'מנהל מערכת',       role: 'admin'   },
];

const STORE_COURSES_SEED = [{
  id: 'linear-algebra-1a',
  title: 'אלגברה לינארית 1א',
  linkedCourseId: 'linear-algebra-1a',
  description: 'גישה דיגיטלית לתרגול, מבחנים, פתרונות וסרטוני הסבר.',
  postPurchaseTier: 'premium',
  active: true,
  order: 0,
  options: [
    {
      id: 'linear-1a-semester',
      planId: 'linear-1a-semester',
      title: 'גישה לסמסטר',
      price: 99,
      durationDays: 180,
      features: ['גישה לכל מבחני הקורס', 'פתרונות וסרטוני הסבר', 'גישה למשך 180 ימים'],
      active: true,
      order: 0,
    },
  ],
}];

// ── Main ───────────────────────────────────────────────────────────────────

// Seed course topic taxonomies + a few sample topic_assignments, mirroring the
// deterministic doc ids and exam-doc topicIds cache used by the admin write path.
async function seedTopicsAndAssignments() {
  console.log('\n🏷️  Creating topics + assignments...');
  const FieldValue = admin.firestore.FieldValue;

  for (const [courseId, topics] of Object.entries(TOPICS_SEED)) {
    for (const t of topics) {
      await db.collection('courses').doc(courseId).collection('topics').doc(t.id).set({
        name: t.name, description: t.description || '', order: t.order ?? 100,
        status: 'active', createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      });
    }
    console.log(`   ✓ ${topics.length} topics for ${courseId}`);
  }

  for (const a of ASSIGNMENTS_SEED) {
    const base = {
      courseId: a.courseId, examId: a.examId, questionId: a.questionId,
      source: 'ai', updatedAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp(),
      aiMeta: { relatedness: a.relatedness, confidence: a.confidence, model: 'seed', runId: 'seed' },
      needsReview: false,
    };
    // Load the exam so we can also patch the denormalized topicIds cache.
    const examRef = db.collection('exams').doc(a.examId);
    const examSnap = await examRef.get();
    const exam = examSnap.data();
    const questions = (exam?.questions || []).map(q => ({ ...q }));
    const q = questions.find(x => x.id === a.questionId);

    if (a.scope === 'clause') {
      for (const pc of a.perClause) {
        await db.collection('topic_assignments')
          .doc(`${a.examId}__${a.questionId}__${pc.clauseId}`)
          .set({ ...base, clauseId: pc.clauseId, scope: 'clause', topicIds: pc.topicIds });
      }
      if (q) {
        const key = Array.isArray(q.subs) ? 'subs' : (Array.isArray(q.parts) ? 'parts' : null);
        if (key) q[key] = q[key].map(c => {
          const pc = a.perClause.find(p => p.clauseId === c.id);
          return pc ? { ...c, topicIds: pc.topicIds } : c;
        });
      }
    } else {
      await db.collection('topic_assignments')
        .doc(`${a.examId}__${a.questionId}`)
        .set({ ...base, clauseId: null, scope: 'question', topicIds: a.topicIds });
      if (q) q.topicIds = a.topicIds;
    }
    if (exam) await examRef.update({ questions });
  }
  console.log(`   ✓ ${ASSIGNMENTS_SEED.length} sample assignments (+ exam cache)`);
}

async function main() {
  console.log('🌱 VaulTau seed script starting...\n');

  // Read API keys from .env if present
  let anthropicKey = null;
  let geminiKey = null;
  const envPath = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    const buf = fs.readFileSync(envPath);
    // Handle UTF-16 LE (BOM: FF FE) — netlify env:pull writes UTF-16 LE on Windows
    const encoding = (buf[0] === 0xFF && buf[1] === 0xFE) ? 'utf16le' : 'utf8';
    const envContent = buf.toString(encoding).replace(/^\uFEFF/, ''); // strip BOM
    const match = envContent.match(/^ANTHROPIC_API_KEY=(.+)$/m);
    if (match) anthropicKey = match[1].trim();
    const geminiMatch = envContent.match(/^GEMINI_API_KEY=(.+)$/m);
    if (geminiMatch) geminiKey = geminiMatch[1].trim();
  }

  // 1. Clear existing data
  console.log('🧹 Clearing existing data...');
  await clearAllAuthUsers();
  for (const col of ['courses', 'store_courses', 'exams', 'users', 'generate_usage', 'question_ratings', 'ai_questions_cache', 'survey_campaigns']) {
    await clearCollection(col);
  }
  console.log('   ✓ Done\n');

  // 2. Courses
  console.log('📚 Creating courses...');
  for (const course of COURSES) {
    const { id, ...data } = course;
    await setDoc('courses', id, data);
    console.log(`   ✓ ${data.name}`);
  }
  for (const course of STORE_COURSES_SEED) {
    const { id, ...data } = course;
    await setDoc('store_courses', id, data);
    console.log(`   ✓ רכישה: ${data.title}`);
  }

  // 3. Exams
  console.log('\n📝 Creating exams...');
  for (const exam of EXAMS) {
    const { id, ...data } = exam;
    await setDoc('exams', id, data);
    console.log(`   ✓ ${data.title}`);
  }

  // 3b. Topics + sample topic assignments (hierarchical categorization)
  await seedTopicsAndAssignments();

  // 4. Auth users + Firestore users
  console.log('\n👤 Creating users...');
  for (const u of USERS_SEED) {
    const uid = await createAuthUser(u.email, u.password, u.displayName);

    await setDoc('users', uid, {
      uid,
      email:            u.email,
      displayName:      u.displayName,
      role:             u.role,
      subscriptionTier: (u.subscriptionTier === 'basic' || u.subscriptionTier === 'premium') ? u.subscriptionTier : 'free',
      isPremium:        u.subscriptionTier === 'premium',
      starredQuestions: [],
      difficultyVotes:  {},
      freeSubjectAccess: {},
      freeVideoAccessByCourse: {},
      savedCourses:     u.savedCourses || [],
    });

    console.log(`   ✓ ${u.email} (uid: ${uid})`);
  }

  console.log('\n✅ Seed complete!');
  console.log('   Stop the emulator cleanly (Ctrl+C) to save data to emulator-data/');
  console.log('\n   Login credentials:');
  USERS_SEED.forEach(u => console.log(`   ${u.email} / ${u.password}`));

  // 5. settings/api_keys
  console.log('\n⚙️  Creating settings...');
  const apiKeys = {};
  if (anthropicKey) apiKeys.anthropic = anthropicKey;
  if (geminiKey)    apiKeys.gemini    = geminiKey;
  if (Object.keys(apiKeys).length) {
    await setDoc('settings', 'api_keys', apiKeys);
    console.log(`   ✓ settings/api_keys (${Object.keys(apiKeys).join(', ')} seeded)`);
  } else {
    console.warn('   ⚠️  No API keys found in .env — skipping settings/api_keys');
    console.warn('       AI features will not work in the emulator until you add them.');
  }

  // 6. settings/global
  // No activeSurveyCampaignId by default — admin activates a course-targeted
  // survey campaign from the admin panel (ניהול סקר).
  await setDoc('settings', 'global', {});
  console.log('   ✓ settings/global');

  // 7. AI monitoring seed data (generate_usage, question_ratings, ai_questions_cache)
  console.log('\n🤖 Creating AI monitoring seed data...');

  const todayStr = new Date().toISOString().slice(0, 10);
  const now = new Date();
  const apis = ['gemini', 'gemini', 'gemini', 'gemini', 'claude'];
  const statuses = ['success', 'success', 'success', 'success', 'success', 'success', 'error'];

  // generate_usage: 15 entries for today
  for (let i = 0; i < 15; i++) {
    const ts = new Date(now.getTime() - i * 600000); // every 10 min
    const api = apis[i % apis.length];
    const status = statuses[i % statuses.length];
    await createDoc('generate_usage', {
      uid: 'seed-user-' + (i % 3),
      api,
      latencyMs: 800 + Math.floor(Math.random() * 1200),
      cached: i % 4 === 0,
      promptLength: 200 + Math.floor(Math.random() * 300),
      responseLength: 500 + Math.floor(Math.random() * 1000),
      status,
      errorMessage: status === 'error' ? 'Gemini API 429 rate limited' : '',
      timestamp: ts.toISOString(),
      date_key: todayStr,
    });
  }
  console.log('   ✓ 15 generate_usage entries');

  // question_ratings: 8 entries
  for (let i = 0; i < 8; i++) {
    await createDoc('question_ratings', {
      uid: 'seed-user-' + (i % 3),
      questionId: 'q' + (i + 1),
      rating: i < 6 ? 'up' : 'down',
      generatedTextPreview: 'שאלה לדוגמה מספר ' + (i + 1),
      courseId: i % 2 === 0 ? 'calculus' : 'datastructs',
      createdAt: new Date(now.getTime() - i * 3600000).toISOString(),
    });
  }
  console.log('   ✓ 8 question_ratings entries');

  // ai_questions_cache: 3 entries
  for (let i = 0; i < 3; i++) {
    await setDoc('ai_questions_cache', 'cache-' + i, {
      courseId: i % 2 === 0 ? 'calculus' : 'datastructs',
      items: [{ text: 'שאלת דוגמה מטמון ' + i, createdAt: now.toISOString() }],
    });
  }
  console.log('   ✓ 3 ai_questions_cache entries');

  console.log('\n✅ All done!');
}

main().catch(err => {
  console.error('\n❌ Seed failed:', err.message);
  console.error('   Make sure the emulator is running: npm run emulator');
  process.exit(1);
});

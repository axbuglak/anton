// Synthetic data for the retrieval eval (P4-08). Invented notes and invented questions: no real
// vault, no personal data. The questions do NOT name the note they are answered by.

export interface EvalNote {
  readonly path: string;
  readonly content: string;
}

export interface EvalQuestion {
  readonly question: string;
  /** The vault-relative path of the note that holds the answer. */
  readonly expectedPath: string;
  readonly language: "en" | "de" | "ru" | "uk";
}

export const EVAL_NOTES: readonly EvalNote[] = [
  {
    path: "Home/Garden/tomato-care.md",
    content:
      "# Tomato care\n\nWater tomatoes early in the morning, about two litres per plant. Pinch out the side shoots every week. Blossom end rot comes from uneven watering, not from missing calcium.\n",
  },
  {
    path: "Home/Garden/compost.md",
    content:
      "# Compost\n\nLayer green and brown material and keep the pile damp like a wrung sponge. Turn it every three weeks. Do not add cooked food.\n",
  },
  {
    path: "Home/Garden/roses.md",
    content:
      "# Roses\n\nPrune the roses in late February. Feed them with horn shavings in spring and mulch in autumn.\n",
  },
  {
    path: "Home/Heating/boiler-service.md",
    content:
      "# Boiler\n\nThe boiler is a gas model from 2017. The service is due every October. Water pressure should sit between 1.2 and 1.5 bar, top up the water when it drops below.\n",
  },
  {
    path: "Home/Car/car-maintenance.md",
    content:
      "# Car\n\nWinter tyres go on in October and come off at Easter. The last oil change was at 84000 km. The insurance renews in November.\n",
  },
  {
    path: "Travel/lisbon-trip.md",
    content:
      "# Lisbon trip\n\nFlight on 14 May. We stay in a small hotel in Alfama, close to the tram stop. Budget is 900 euro for the week. Try the custard tarts at the old bakery.\n",
  },
  {
    path: "Travel/packing-list.md",
    content:
      "# Packing list\n\nPassport, power adapter, sunscreen, hiking shoes, a light rain jacket and a book.\n",
  },
  {
    path: "Work/meeting-2026-03-02.md",
    content:
      "# Weekly sync\n\nDecided to move the release of the reporting module to 20 March. Anna takes the migration script. Still open: the load test results are missing.\n",
  },
  {
    path: "Work/retro-q1.md",
    content:
      "# Retrospective Q1\n\nDeployments were slow because the staging database was shared between teams. Action: give every team its own staging database.\n",
  },
  {
    path: "Work/onboarding-checklist.md",
    content:
      "# Onboarding\n\nNew colleagues get a laptop, a VPN token and access to the wiki on the first day. A buddy shows them the build pipeline.\n",
  },
  {
    path: "Health/running-plan.md",
    content:
      "# Running plan\n\nHalf marathon training: three runs per week. The long run is on Sunday and grows by one kilometre each week. Friday is the rest day.\n",
  },
  {
    path: "Cooking/sourdough.md",
    content:
      "# Sourdough\n\n500 g flour, 350 g water, 100 g starter and 10 g salt. Let the dough rise for five hours at 24 degrees, then bake it for 45 minutes at 240 degrees in a cast iron pot.\n",
  },
  {
    path: "Cooking/lentil-soup.md",
    content: "# Lentil soup\n\nRed lentils with cumin and lemon juice. Ready in 25 minutes.\n",
  },
  {
    path: "Finance/subscriptions.md",
    content:
      "# Subscriptions\n\nStreaming costs 12.99 per month, cloud storage 2.99 and the newspaper 9.90. Cancel the newspaper trial before 1 April.\n",
  },
  {
    path: "Reading/books-2026.md",
    content:
      "# Books 2026\n\nFinished the novel about trees. Next up: a book about medieval trade. Lena recommended the essays by Rebecca Solnit.\n",
  },
  {
    path: "Learning/spanish-vocab.md",
    content:
      "# Spanish words\n\nmadrugada means the early hours of the morning. sobremesa means the time spent at the table after a meal.\n",
  },
  {
    path: "Misc/gift-ideas.md",
    content:
      "# Gift ideas\n\nMara's birthday is on 9 June. A ceramic pour-over coffee set would be a good present.\n",
  },
  {
    path: "Misc/bike.md",
    content:
      "# Bike\n\nReplace the rear brake pads soon. Put lube on the chain every 300 km and pump the tyres to 4 bar.\n",
  },
  {
    path: "Projects/product-ideas.md",
    content:
      "# Product ideas\n\nIdea: push to talk voice input in German and English. Idea: a weekly summary of new notes.\n",
  },
  {
    path: "Haushalt/waschmaschine.md",
    content:
      "# Waschmaschine\n\nDie Waschmaschine zeigt den Fehler E18, wenn der Abflussschlauch verstopft ist. Das Flusensieb alle drei Monate reinigen.\n",
  },
  {
    path: "Haushalt/muelltrennung.md",
    content:
      "# Müll\n\nDie gelbe Tonne wird alle zwei Wochen am Donnerstag abgeholt. Der Biomüll wird jeden Dienstag geleert.\n",
  },
  {
    path: "Дом/дача.md",
    content:
      "# Дача\n\nВодопровод на даче нужно перекрыть на зиму до первых заморозков. Ключ от сарая лежит под зелёным горшком у крыльца.\n",
  },
  {
    path: "Дом/борщ.md",
    content:
      "# Борщ\n\nСвёкла, капуста и говядина на кости. Варить два часа. Добавить немного уксуса, чтобы сохранить цвет.\n",
  },
  {
    path: "Подорожі/карпати.md",
    content:
      "# Карпати\n\nПохід на Говерлу від Заросляка займає близько п'яти годин вгору. Обов'язково взяти дощовик і теплу кофту.\n",
  },
  {
    path: "Дім/інтернет.md",
    content:
      "# Інтернет\n\nТариф провайдера п'ятсот мегабіт. Договір закінчується в липні, тоді треба порівняти ціни.\n",
  },
];

export const EVAL_QUESTIONS: readonly EvalQuestion[] = [
  {
    question: "How many litres of water should each tomato plant get?",
    expectedPath: "Home/Garden/tomato-care.md",
    language: "en",
  },
  {
    question:
      "In which month does the boiler need its yearly check and what water pressure is right?",
    expectedPath: "Home/Heating/boiler-service.md",
    language: "en",
  },
  {
    question: "Where do we stay in Lisbon and what is the budget?",
    expectedPath: "Travel/lisbon-trip.md",
    language: "en",
  },
  {
    question: "What did we decide about the release date of the reporting module?",
    expectedPath: "Work/meeting-2026-03-02.md",
    language: "en",
  },
  {
    question:
      "How much flour and water goes into the bread with the starter, and how long does it bake?",
    expectedPath: "Cooking/sourdough.md",
    language: "en",
  },
  {
    question: "Which trial do I have to cancel before April?",
    expectedPath: "Finance/subscriptions.md",
    language: "en",
  },
  {
    question: "What did Lena recommend that I read?",
    expectedPath: "Reading/books-2026.md",
    language: "en",
  },
  {
    question: "When do the winter tyres go on and when does the insurance renew?",
    expectedPath: "Home/Car/car-maintenance.md",
    language: "en",
  },
  {
    question: "Which day is my rest day in the half marathon training?",
    expectedPath: "Health/running-plan.md",
    language: "en",
  },
  {
    question: "What does sobremesa mean?",
    expectedPath: "Learning/spanish-vocab.md",
    language: "en",
  },
  {
    question: "When is Mara's birthday and what could I give her?",
    expectedPath: "Misc/gift-ideas.md",
    language: "en",
  },
  {
    question: "Why were our deployments so slow in the first quarter?",
    expectedPath: "Work/retro-q1.md",
    language: "en",
  },
  {
    question: "How often should I put lube on the chain of my bicycle?",
    expectedPath: "Misc/bike.md",
    language: "en",
  },
  {
    question: "Was bedeutet der Fehler E18 an dem Gerät, das die Wäsche reinigt?",
    expectedPath: "Haushalt/waschmaschine.md",
    language: "de",
  },
  {
    question: "Wann wird bei uns die gelbe Tonne abgeholt?",
    expectedPath: "Haushalt/muelltrennung.md",
    language: "de",
  },
  {
    question: "Где лежит ключ от сарая?",
    expectedPath: "Дом/дача.md",
    language: "ru",
  },
  {
    question: "Сколько времени нужно варить свёклу с капустой и говядиной?",
    expectedPath: "Дом/борщ.md",
    language: "ru",
  },
  {
    question: "Скільки годин іти вгору на Говерлу?",
    expectedPath: "Подорожі/карпати.md",
    language: "uk",
  },
];

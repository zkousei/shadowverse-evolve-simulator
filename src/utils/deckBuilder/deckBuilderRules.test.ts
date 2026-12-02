import { describe, expect, it } from 'vitest';
import { CLASS } from '../../models/class';
import type { DeckRuleConfig } from '../../models/deckRule';
import { getDisplayDedupKey, type DeckBuilderCardData } from '../../models/deckBuilderCard';
import {
  appendRelatedTokensToDeckState,
  createImportedDeckSanitizer,
  canAddCardToDeckState,
  canAddCardToSection,
  getAllowedSections,
  getCardAdditionProgress,
  getDeckLimit,
  getDeckValidationMessages,
  isCardAllowedByRule,
  isRuleConfigured,
  sanitizeImportedDeckState,
  sanitizeImportedSection,
  validateDeckState,
} from './deckBuilderRules';

const mainCard: DeckBuilderCardData = {
  id: 'BP01-001',
  name: 'Main Card',
  image: '/main.png',
  class: 'ロイヤル',
  type: 'フォロワー',
  card_kind_normalized: 'follower',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const neutralCard: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP01-002',
  name: 'Neutral Card',
  class: 'ニュートラル',
};

const variantMainCard: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP01-099',
  rarity: 'PR',
  product_name: 'Promo Pack',
};

const witchCard: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP01-003',
  name: 'Witch Card',
  class: 'ウィッチ',
};

const dragonCard: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP01-004',
  name: 'Dragon Card',
  class: 'ドラゴン',
};

const evolveCard: DeckBuilderCardData = {
  id: 'EV01-001',
  name: 'Evolve Card',
  image: '/evolve.png',
  class: 'ロイヤル',
  type: 'フォロワー・アドバンス',
  card_kind_normalized: 'advance_follower',
  deck_section: 'evolve',
  is_token: false,
  is_evolve_card: true,
  is_deck_build_legal: true,
};

const advanceAmuletCard: DeckBuilderCardData = {
  id: 'EV01-010',
  name: 'Advance Amulet',
  image: '/advance-amulet.png',
  class: 'ロイヤル',
  type: 'アミュレット・アドバンス',
  card_kind_normalized: 'advance_amulet',
  deck_section: 'evolve',
  is_token: false,
  is_evolve_card: true,
  is_deck_build_legal: true,
};

const rapidFireCard: DeckBuilderCardData = {
  id: 'BP11-045',
  name: 'ラピッドファイア',
  image: '/rapid-fire.png',
  class: 'ウィッチ',
  type: 'スペル',
  card_kind_normalized: 'spell',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const onionArmyCard: DeckBuilderCardData = {
  id: 'BP09-049',
  name: 'オニオン軍団',
  image: '/onion-army.png',
  class: 'ウィッチ',
  type: 'フォロワー',
  card_kind_normalized: 'follower',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const bannedConstructedCard: DeckBuilderCardData = {
  id: 'BP10-061',
  name: 'リザードランナー アンドゥー',
  image: '/lizard-runner-undo.png',
  class: 'ドラゴン',
  type: 'アミュレット',
  card_kind_normalized: 'amulet',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const limitedConstructedDragonCard: DeckBuilderCardData = {
  id: 'BP15-066',
  name: '烈絶の崇拝者',
  image: '/worshipper-of-disdain.png',
  class: 'ドラゴン',
  type: 'フォロワー',
  card_kind_normalized: 'follower',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const limitedCrossoverMainCard: DeckBuilderCardData = {
  id: 'BP14-022',
  name: '天下の大泥棒・ジエモン',
  image: '/jiemon-main.png',
  class: 'ロイヤル',
  type: 'フォロワー',
  card_kind_normalized: 'follower',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const limitedCrossoverEvolveCard: DeckBuilderCardData = {
  id: 'BP14-023',
  name: '天下の大泥棒・ジエモン',
  image: '/jiemon-evolve.png',
  class: 'ロイヤル',
  type: 'フォロワー・エボルヴ',
  card_kind_normalized: 'evolve_follower',
  deck_section: 'evolve',
  is_token: false,
  is_evolve_card: true,
  is_deck_build_legal: true,
};

const bannedCrossoverMainCard: DeckBuilderCardData = {
  id: 'BP19-104',
  name: 'セイントタイガー',
  image: '/saint-tiger-main.png',
  class: 'ビショップ',
  type: 'フォロワー',
  card_kind_normalized: 'follower',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const bannedCrossoverEvolveCard: DeckBuilderCardData = {
  id: 'BP19-105',
  name: 'セイントタイガー',
  image: '/saint-tiger-evolve.png',
  class: 'ビショップ',
  type: 'フォロワー・エボルヴ',
  card_kind_normalized: 'evolve_follower',
  deck_section: 'evolve',
  is_token: false,
  is_evolve_card: true,
  is_deck_build_legal: true,
};

const allowedBishopEvolveCard: DeckBuilderCardData = {
  ...bannedCrossoverEvolveCard,
  id: 'EV01-020',
  name: 'Allowed Bishop Evolve',
  image: '/allowed-bishop-evolve.png',
};

const tokenCard: DeckBuilderCardData = {
  id: 'TK01-001',
  name: 'Token Card',
  image: '/token.png',
  class: 'エルフ',
  type: 'アミュレット・トークン',
  card_kind_normalized: 'token_amulet',
  deck_section: 'token',
  is_token: true,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const crestTokenCard: DeckBuilderCardData = {
  id: 'TK01-020',
  name: 'Crest Token',
  image: '/crest.png',
  class: '-',
  type: 'クレスト・トークン',
  card_kind_normalized: 'token_crest',
  is_token: true,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const treasureTokenCard: DeckBuilderCardData = {
  id: 'TK01-030',
  name: 'Treasure Token',
  image: '/treasure.png',
  class: '-',
  type: 'トレジャー・トークン',
  card_kind_normalized: 'token_treasure',
  is_token: true,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const royalLeaderCard: DeckBuilderCardData = {
  id: 'LDR01-001',
  name: 'Royal Leader',
  image: '/leader-royal.png',
  class: 'ロイヤル',
  type: 'リーダー',
  card_kind_normalized: 'leader',
  deck_section: 'leader',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const witchLeaderCard: DeckBuilderCardData = {
  ...royalLeaderCard,
  id: 'LDR01-002',
  name: 'Witch Leader',
  image: '/leader-witch.png',
  class: 'ウィッチ',
};

const dragonLeaderCard: DeckBuilderCardData = {
  ...royalLeaderCard,
  id: 'LDR01-003',
  name: 'Dragon Leader',
  image: '/leader-dragon.png',
  class: 'ドラゴン',
};

const titleCard: DeckBuilderCardData = {
  ...mainCard,
  id: 'CP01-001',
  name: 'Title Card',
  title: 'ウマ娘 プリティーダービー',
};

const titleTokenCard: DeckBuilderCardData = {
  ...tokenCard,
  id: 'CP01-T01',
  name: 'Title Token',
  title: 'ウマ娘 プリティーダービー',
};

const relatedTokenVariantA: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-010',
  name: 'Shared Token',
  image: '/shared-token-a.png',
};

const relatedTokenVariantB: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-011',
  name: 'Shared Token',
  image: '/shared-token-b.png',
};

const secondaryRelatedToken: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-012',
  name: 'Support Token',
  image: '/support-token.png',
};

const chainedRelatedToken: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-013',
  name: 'Chained Token',
  image: '/chained-token.png',
};

const mainCardWithRelatedTokens: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP01-010',
  name: 'Source Main Card',
  related_cards: [
    { id: relatedTokenVariantA.id, name: relatedTokenVariantA.name },
    { id: secondaryRelatedToken.id, name: secondaryRelatedToken.name },
    { id: evolveCard.id, name: evolveCard.name },
  ],
};

const evolveCardWithRelatedTokens: DeckBuilderCardData = {
  ...evolveCard,
  id: 'EV01-010',
  name: 'Source Evolve Card',
  related_cards: [
    { id: relatedTokenVariantB.id, name: relatedTokenVariantB.name },
  ],
};

const leaderCardWithRelatedTokens: DeckBuilderCardData = {
  ...royalLeaderCard,
  id: 'LDR01-010',
  name: 'Source Leader Card',
  related_cards: [
    { id: secondaryRelatedToken.id, name: secondaryRelatedToken.name },
  ],
};

const tokenCardWithRelatedTokens: DeckBuilderCardData = {
  ...relatedTokenVariantA,
  related_cards: [
    { id: chainedRelatedToken.id, name: chainedRelatedToken.name },
  ],
};

const deeplyChainedRelatedToken: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-014',
  name: 'Deeply Chained Token',
  image: '/deeply-chained-token.png',
};

const allowedRelatedTokenWhite: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-030',
  name: '新約・白の章',
  image: '/white-chapter.png',
  related_cards: [
    { id: 'TK01-031', name: '新約・黒の章' },
  ],
};

const allowedRelatedTokenBlack: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-031',
  name: '新約・黒の章',
  image: '/black-chapter.png',
  related_cards: [
    { id: 'TK01-030', name: '新約・白の章' },
  ],
};

const mainCardWithAllowedRelatedToken: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP01-030',
  name: 'Source Allowed Related Token Card',
  related_cards: [
    { id: allowedRelatedTokenWhite.id, name: allowedRelatedTokenWhite.name },
  ],
};

const emergencySummonToken: DeckBuilderCardData = {
  ...tokenCard,
  id: 'BP21-T04',
  name: '緊急召喚',
  card_kind_normalized: 'token_amulet',
  type: 'アミュレット・トークン',
  related_cards: [
    { id: 'BP12-T07', name: '防御型ゴーレム' },
    { id: 'BP16-T01', name: 'ガーディアンゴーレム' },
  ],
};

const defensiveGolemToken: DeckBuilderCardData = {
  ...tokenCard,
  id: 'BP12-T07',
  name: '防御型ゴーレム',
};

const guardianGolemToken: DeckBuilderCardData = {
  ...tokenCard,
  id: 'BP16-T01',
  name: 'ガーディアンゴーレム',
};

const mainCardWithEmergencySummonToken: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP21-044',
  name: '神秘の魔法陣',
  related_cards: [
    { id: emergencySummonToken.id, name: emergencySummonToken.name },
  ],
};

const cyclicRelatedTokenA: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-020',
  name: 'Cyclic Token A',
  image: '/cyclic-token-a.png',
  related_cards: [
    { id: 'TK01-021', name: 'Cyclic Token B' },
  ],
};

const cyclicRelatedTokenB: DeckBuilderCardData = {
  ...tokenCard,
  id: 'TK01-021',
  name: 'Cyclic Token B',
  image: '/cyclic-token-b.png',
  related_cards: [
    { id: 'TK01-020', name: 'Cyclic Token A' },
  ],
};

const mainCardWithCyclicRelatedToken: DeckBuilderCardData = {
  ...mainCard,
  id: 'BP01-020',
  name: 'Source Cyclic Token Card',
  related_cards: [
    { id: cyclicRelatedTokenA.id, name: cyclicRelatedTokenA.name },
  ],
};

const cutthroatCard: DeckBuilderCardData = {
  id: 'BP19-110',
  name: '機鋒の咎人・カットスロート',
  image: '/cutthroat.png',
  class: 'ニュートラル',
  type: 'フォロワー',
  card_kind_normalized: 'follower',
  deck_section: 'main',
  is_token: false,
  is_evolve_card: false,
  is_deck_build_legal: true,
};

const cutthroatEvolveCard: DeckBuilderCardData = {
  id: 'BP19-111',
  name: '機鋒の咎人・カットスロート',
  image: '/cutthroat-evolve.png',
  class: 'ニュートラル',
  type: 'フォロワー・エボルヴ',
  card_kind_normalized: 'evolve_follower',
  deck_section: 'evolve',
  is_token: false,
  is_evolve_card: true,
  is_deck_build_legal: true,
};

const fakeCutthroatCard: DeckBuilderCardData = {
  ...cutthroatCard,
  id: 'FAKE-001',
  name: '機鋒の咎人・カットスロートの弟子',
};

const constructedRoyalRule: DeckRuleConfig = {
  format: 'constructed',
  identityType: 'class',
  selectedClass: CLASS.ROYAL,
  selectedTitle: null,
  selectedClasses: [null, null],
};

const crossoverRule: DeckRuleConfig = {
  format: 'crossover',
  identityType: 'class',
  selectedClass: null,
  selectedTitle: null,
  selectedClasses: [CLASS.ROYAL, CLASS.WITCH],
};

const constructedDragonRule: DeckRuleConfig = {
  format: 'constructed',
  identityType: 'class',
  selectedClass: CLASS.DRAGON,
  selectedTitle: null,
  selectedClasses: [null, null],
};

const crossoverBishopWitchRule: DeckRuleConfig = {
  format: 'crossover',
  identityType: 'class',
  selectedClass: null,
  selectedTitle: null,
  selectedClasses: [CLASS.BISHOP, CLASS.WITCH],
};

describe('deckBuilderRules', () => {
  it('returns the allowed deck section for each card', () => {
    expect(getAllowedSections(mainCard)).toEqual(['main']);
    expect(getAllowedSections(evolveCard)).toEqual(['evolve']);
    expect(getAllowedSections(advanceAmuletCard)).toEqual(['evolve']);
    expect(getAllowedSections(royalLeaderCard)).toEqual(['leader']);
    expect(getAllowedSections(tokenCard)).toEqual(['token']);
    expect(getAllowedSections(crestTokenCard)).toEqual(['token']);
    expect(getAllowedSections(treasureTokenCard)).toEqual(['token']);
  });

  it('accepts cards only in their legal deck section', () => {
    expect(canAddCardToSection(mainCard, 'main')).toBe(true);
    expect(canAddCardToSection(mainCard, 'evolve')).toBe(false);
    expect(canAddCardToSection(evolveCard, 'evolve')).toBe(true);
    expect(canAddCardToSection(advanceAmuletCard, 'evolve')).toBe(true);
    expect(canAddCardToSection(evolveCard, 'main')).toBe(false);
    expect(canAddCardToSection(royalLeaderCard, 'leader')).toBe(true);
    expect(canAddCardToSection(tokenCard, 'main')).toBe(false);
    expect(canAddCardToSection(crestTokenCard, 'token')).toBe(true);
    expect(canAddCardToSection(crestTokenCard, 'main')).toBe(false);
    expect(canAddCardToSection(treasureTokenCard, 'token')).toBe(true);
    expect(canAddCardToSection(treasureTokenCard, 'main')).toBe(false);
  });

  it('prevents adding more than three effective copies per main or evolve deck', () => {
    expect(canAddCardToDeckState(mainCard, 'main', {
      mainDeck: [mainCard, variantMainCard, { ...variantMainCard, id: 'BP01-100' }],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, constructedRoyalRule)).toBe(false);

    expect(canAddCardToDeckState(evolveCard, 'evolve', {
      mainDeck: [],
      evolveDeck: [evolveCard, { ...evolveCard, id: 'EV01-002' }, { ...evolveCard, id: 'EV01-003' }],
      leaderCards: [],
      tokenDeck: [],
    }, constructedRoyalRule)).toBe(false);
  });

  it('allows ability-based copy limit exceptions for matching cards', () => {
    const rapidFireDeck = {
      mainDeck: Array.from({ length: 5 }, (_, index) => ({ ...rapidFireCard, id: `BP11-0${45 + index}` })),
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    };
    expect(canAddCardToDeckState(rapidFireCard, 'main', rapidFireDeck, crossoverRule)).toBe(true);

    const fullRapidFireDeck = {
      ...rapidFireDeck,
      mainDeck: [...rapidFireDeck.mainDeck, { ...rapidFireCard, id: 'BP11-P12' }],
    };
    expect(canAddCardToDeckState(rapidFireCard, 'main', fullRapidFireDeck, crossoverRule)).toBe(false);

    const onionArmyDeck = {
      mainDeck: Array.from({ length: 49 }, (_, index) => ({ ...onionArmyCard, id: `BP09-${100 + index}` })),
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    };
    expect(canAddCardToDeckState(onionArmyCard, 'main', onionArmyDeck, crossoverRule)).toBe(true);
  });

  it('applies policy bans and restrictions per format', () => {
    expect(canAddCardToDeckState(bannedConstructedCard, 'main', {
      mainDeck: [],
      evolveDeck: [],
      leaderCards: [royalLeaderCard],
      tokenDeck: [],
    }, constructedDragonRule)).toBe(false);

    expect(canAddCardToDeckState(limitedConstructedDragonCard, 'main', {
      mainDeck: [],
      evolveDeck: [],
      leaderCards: [dragonLeaderCard],
      tokenDeck: [],
    }, constructedDragonRule)).toBe(true);

    expect(canAddCardToDeckState(limitedConstructedDragonCard, 'main', {
      mainDeck: [limitedConstructedDragonCard],
      evolveDeck: [],
      leaderCards: [dragonLeaderCard],
      tokenDeck: [],
    }, constructedDragonRule)).toBe(false);

    expect(canAddCardToDeckState(limitedCrossoverMainCard, 'main', {
      mainDeck: [],
      evolveDeck: [],
      leaderCards: [royalLeaderCard, witchLeaderCard],
      tokenDeck: [],
    }, crossoverRule)).toBe(true);

    expect(canAddCardToDeckState(limitedCrossoverMainCard, 'main', {
      mainDeck: [limitedCrossoverMainCard],
      evolveDeck: [],
      leaderCards: [royalLeaderCard, witchLeaderCard],
      tokenDeck: [],
    }, crossoverRule)).toBe(false);

    expect(canAddCardToDeckState(limitedCrossoverEvolveCard, 'evolve', {
      mainDeck: [limitedCrossoverMainCard],
      evolveDeck: [limitedCrossoverEvolveCard, { ...limitedCrossoverEvolveCard, id: 'BP14-P06' }],
      leaderCards: [royalLeaderCard, witchLeaderCard],
      tokenDeck: [],
    }, crossoverRule)).toBe(true);

    expect(canAddCardToDeckState(bannedCrossoverMainCard, 'main', {
      mainDeck: [],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, crossoverBishopWitchRule)).toBe(false);

    expect(canAddCardToDeckState(bannedCrossoverEvolveCard, 'evolve', {
      mainDeck: [],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, crossoverBishopWitchRule)).toBe(true);
  });

  it('applies constructed class and title restrictions when adding cards', () => {
    expect(isRuleConfigured(constructedRoyalRule)).toBe(true);
    expect(canAddCardToSection(mainCard, 'main', constructedRoyalRule)).toBe(true);
    expect(canAddCardToSection(neutralCard, 'main', constructedRoyalRule)).toBe(true);
    expect(canAddCardToSection(evolveCard, 'evolve', constructedRoyalRule)).toBe(true);
    expect(canAddCardToSection(royalLeaderCard, 'leader', constructedRoyalRule)).toBe(true);
    expect(canAddCardToSection(tokenCard, 'token', constructedRoyalRule)).toBe(true);
    expect(isCardAllowedByRule(dragonCard, constructedRoyalRule)).toBe(false);

    const constructedTitleRule: DeckRuleConfig = {
      format: 'constructed',
      identityType: 'title',
      selectedClass: null,
      selectedTitle: 'ウマ娘 プリティーダービー',
      selectedClasses: [null, null],
    };
    expect(canAddCardToSection(titleCard, 'main', constructedTitleRule)).toBe(true);
    expect(canAddCardToSection(tokenCard, 'token', constructedTitleRule)).toBe(true);
    expect(canAddCardToSection(titleTokenCard, 'token', constructedTitleRule)).toBe(true);
    expect(isCardAllowedByRule(mainCard, constructedTitleRule)).toBe(false);
  });

  it('applies crossover restrictions to the selected classes, neutral cards, and tokens', () => {
    expect(isRuleConfigured(crossoverRule)).toBe(true);
    expect(getDeckLimit('leader', crossoverRule)).toBe(2);
    expect(canAddCardToSection(mainCard, 'main', crossoverRule)).toBe(true);
    expect(canAddCardToSection(witchCard, 'main', crossoverRule)).toBe(true);
    expect(canAddCardToSection(neutralCard, 'main', crossoverRule)).toBe(true);
    expect(canAddCardToSection(tokenCard, 'token', crossoverRule)).toBe(true);
    expect(canAddCardToSection(royalLeaderCard, 'leader', crossoverRule)).toBe(true);
    expect(canAddCardToSection(witchLeaderCard, 'leader', crossoverRule)).toBe(true);
    expect(canAddCardToSection(dragonCard, 'main', crossoverRule)).toBe(false);

    const duplicateClassRule: DeckRuleConfig = {
      ...crossoverRule,
      selectedClasses: [CLASS.ROYAL, CLASS.ROYAL],
    };
    expect(isRuleConfigured(duplicateClassRule)).toBe(false);
  });

  it('sanitizes imported deck sections against the current card catalog', () => {
    const sanitizedMain = sanitizeImportedSection([mainCard, evolveCard], [mainCard, evolveCard], 'main');
    const sanitizedEvolve = sanitizeImportedSection([mainCard, evolveCard], [mainCard, evolveCard], 'evolve');

    expect(sanitizedMain).toEqual([mainCard]);
    expect(sanitizedEvolve).toEqual([evolveCard]);
  });

  it('sanitizes imported duplicate variants beyond the effective three-copy limit', () => {
    const duplicateMainCards = [
      mainCard,
      variantMainCard,
      { ...variantMainCard, id: 'BP01-100' },
      { ...variantMainCard, id: 'BP01-101' },
    ];

    const sanitizedMain = sanitizeImportedSection(duplicateMainCards, duplicateMainCards, 'main', constructedRoyalRule);
    expect(sanitizedMain).toHaveLength(3);
  });

  it('keeps ability-based extra copies during import sanitize', () => {
    const rapidFireCopies = Array.from({ length: 7 }, (_, index) => ({
      ...rapidFireCard,
      id: `BP11-RF-${index + 1}`,
    }));

    const sanitizedMain = sanitizeImportedSection(rapidFireCopies, rapidFireCopies, 'main', crossoverRule);
    expect(sanitizedMain).toHaveLength(6);
  });

  it('drops banned cards and trims limited cards during import sanitize', () => {
    const sanitizedMain = sanitizeImportedSection(
      [
        bannedConstructedCard,
        limitedConstructedDragonCard,
        { ...limitedConstructedDragonCard, id: 'BP15-P14' },
      ],
      [
        bannedConstructedCard,
        limitedConstructedDragonCard,
        { ...limitedConstructedDragonCard, id: 'BP15-P14' },
      ],
      'main',
      constructedDragonRule
    );

    expect(sanitizedMain).toEqual([limitedConstructedDragonCard]);

    const sanitizedCrossoverMain = sanitizeImportedSection(
      [bannedCrossoverMainCard, witchCard],
      [bannedCrossoverMainCard, witchCard],
      'main',
      crossoverBishopWitchRule
    );
    const sanitizedCrossoverEvolve = sanitizeImportedSection(
      [bannedCrossoverEvolveCard, allowedBishopEvolveCard],
      [bannedCrossoverEvolveCard, allowedBishopEvolveCard],
      'evolve',
      crossoverBishopWitchRule
    );

    expect(sanitizedCrossoverMain).toEqual([witchCard]);
    expect(sanitizedCrossoverEvolve).toEqual([bannedCrossoverEvolveCard, allowedBishopEvolveCard]);
  });

  it('sanitizes imported deck states for both new and legacy leader formats', () => {
    const catalog = [
      mainCard,
      witchCard,
      evolveCard,
      royalLeaderCard,
      witchLeaderCard,
      tokenCard,
      dragonCard,
    ];

    const sanitizedCrossoverDeck = sanitizeImportedDeckState({
      mainDeck: [mainCard, dragonCard],
      evolveDeck: [evolveCard],
      leaderCards: [royalLeaderCard, witchLeaderCard],
      tokenDeck: [tokenCard],
    }, catalog, crossoverRule);

    expect(sanitizedCrossoverDeck).toEqual({
      mainDeck: [mainCard],
      evolveDeck: [evolveCard],
      leaderCards: [royalLeaderCard, witchLeaderCard],
      tokenDeck: [tokenCard],
    });

    const sanitizedLegacyDeck = sanitizeImportedDeckState({
      leaderCard: royalLeaderCard,
    }, catalog, constructedRoyalRule);

    expect(sanitizedLegacyDeck.leaderCards).toEqual([royalLeaderCard]);
  });

  it('appends related token cards from main, evolve, and leader cards during import sanitize', () => {
    const catalog = [
      mainCardWithRelatedTokens,
      evolveCardWithRelatedTokens,
      leaderCardWithRelatedTokens,
      relatedTokenVariantA,
      relatedTokenVariantB,
      secondaryRelatedToken,
      evolveCard,
    ];

    const sanitized = sanitizeImportedDeckState({
      mainDeck: [mainCardWithRelatedTokens],
      evolveDeck: [evolveCardWithRelatedTokens],
      leaderCards: [leaderCardWithRelatedTokens],
      tokenDeck: [],
    }, catalog, constructedRoyalRule);

    expect(sanitized.tokenDeck.map(card => card.id)).toEqual([
      relatedTokenVariantA.id,
      secondaryRelatedToken.id,
    ]);
  });

  it('prefers an existing token variant when related tokens share the same name', () => {
    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [mainCardWithRelatedTokens, evolveCardWithRelatedTokens],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [relatedTokenVariantB],
    }, [
      mainCardWithRelatedTokens,
      evolveCardWithRelatedTokens,
      relatedTokenVariantA,
      relatedTokenVariantB,
      secondaryRelatedToken,
    ], constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([
      relatedTokenVariantB.id,
      secondaryRelatedToken.id,
    ]);
  });

  it('appends allowlisted token related tokens and stops when the allowlisted relation cycles back', () => {
    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [mainCardWithAllowedRelatedToken],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, [
      mainCardWithAllowedRelatedToken,
      allowedRelatedTokenWhite,
      allowedRelatedTokenBlack,
    ], constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([
      allowedRelatedTokenWhite.id,
      allowedRelatedTokenBlack.id,
    ]);
  });

  it('expands allowlisted token relations when the direct token is already present', () => {
    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [mainCardWithAllowedRelatedToken],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [allowedRelatedTokenWhite],
    }, [
      mainCardWithAllowedRelatedToken,
      allowedRelatedTokenWhite,
      allowedRelatedTokenBlack,
    ], constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([
      allowedRelatedTokenWhite.id,
      allowedRelatedTokenBlack.id,
    ]);
  });

  it('appends emergency summon golem tokens from the allowlisted token relation', () => {
    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [mainCardWithEmergencySummonToken],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, [
      mainCardWithEmergencySummonToken,
      emergencySummonToken,
      defensiveGolemToken,
      guardianGolemToken,
    ], constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([
      emergencySummonToken.id,
      defensiveGolemToken.id,
      guardianGolemToken.id,
    ]);
  });

  it.each([
    ['CP05-026', ['CP05-T03', 'CP05-T04', 'CP05-T05', 'CP05-T06'], ['CP05-T10', 'CP05-T12', 'CP05-T11', 'CP05-T09']],
    ['CP05-P18', ['CP05-P87', 'CP05-P88', 'CP05-P89', 'CP05-P90'], ['CP05-P94', 'CP05-P96', 'CP05-P95', 'CP05-P93']],
  ])('appends Dragon Knights and their elements without duplicates for %s', (id, knightIds, elementIds) => {
    const elementNames = ['水晶のエレメント', '風晶のエレメント', '土晶のエレメント', '火晶のエレメント'];
    const elements: DeckBuilderCardData[] = elementNames.map((name, index) => ({
      ...tokenCard,
      id: elementIds[index],
      name,
      type: 'スペル・トークン',
      card_kind_normalized: 'token_spell',
    }));
    const knightNames = ['俊英の双剣士・ランスロット', '不撓不屈の騎士・ヴェイン', '竜殺しの騎士・ジークフリート', '炎帝・パーシヴァル'];
    const knights: DeckBuilderCardData[] = knightNames.map((name, index) => ({
      ...tokenCard,
      id: knightIds[index],
      name,
      related_cards: [{ id: elements[index].id, name: elements[index].name }],
    }));
    const dragonKnights: DeckBuilderCardData = {
      ...mainCard,
      id,
      name: 'ドラゴンナイツ',
      type: 'スペル',
      card_kind_normalized: 'spell',
      related_cards: knights.map(card => ({ id: card.id, name: card.name })),
    };
    const catalog = [dragonKnights, ...knights, ...elements];
    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [dragonKnights, dragonKnights],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, catalog, constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([...knightIds, ...elementIds]);
    expect(appendRelatedTokensToDeckState(deckState, catalog, constructedRoyalRule)).toBe(deckState);

    const existingElement = { ...elements[0], id: 'existing-element-variant' };
    const withExistingTokens = appendRelatedTokensToDeckState({
      mainDeck: [dragonKnights],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [knights[0], existingElement],
    }, catalog, constructedRoyalRule);

    expect(withExistingTokens.tokenDeck.map(card => card.id)).toEqual([
      knights[0].id, existingElement.id, ...knightIds.slice(1), ...elementIds.slice(1),
    ]);
  });

  it('does not append non-allowlisted token related tokens or non-token relations', () => {
    const shallowChainedToken = {
      ...tokenCardWithRelatedTokens,
      related_cards: [
        { id: chainedRelatedToken.id, name: chainedRelatedToken.name },
        { id: mainCard.id, name: mainCard.name },
      ],
    };
    const twoHopChainedToken = {
      ...chainedRelatedToken,
      related_cards: [
        { id: deeplyChainedRelatedToken.id, name: deeplyChainedRelatedToken.name },
      ],
    };

    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [mainCardWithRelatedTokens],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, [
      mainCardWithRelatedTokens,
      shallowChainedToken,
      secondaryRelatedToken,
      twoHopChainedToken,
      deeplyChainedRelatedToken,
      mainCard,
    ], constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([
      shallowChainedToken.id,
      secondaryRelatedToken.id,
    ]);
  });

  it('does not follow non-allowlisted token cycles', () => {
    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [mainCardWithCyclicRelatedToken],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, [
      mainCardWithCyclicRelatedToken,
      cyclicRelatedTokenA,
      cyclicRelatedTokenB,
    ], constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([
      cyclicRelatedTokenA.id,
    ]);
  });

  it('does not recursively append tokens from cards already in the token deck', () => {
    const deckState = appendRelatedTokensToDeckState({
      mainDeck: [mainCard],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [tokenCardWithRelatedTokens],
    }, [
      mainCard,
      tokenCardWithRelatedTokens,
      chainedRelatedToken,
    ], constructedRoyalRule);

    expect(deckState.tokenDeck.map(card => card.id)).toEqual([tokenCardWithRelatedTokens.id]);
  });

  it('reports invalid deck placements and deck size overflow', () => {
    const issues = validateDeckState({
      mainDeck: [mainCard, evolveCard],
      evolveDeck: Array.from({ length: 11 }, () => evolveCard),
      leaderCards: [],
      tokenDeck: [],
    });

    expect(issues).toEqual(
      expect.arrayContaining([
        { code: 'invalid-section', deck: 'main', cardId: evolveCard.id },
        { code: 'limit-exceeded', deck: 'evolve' },
      ])
    );
  });

  it('reports rule violations for cards that do not match the selected rule', () => {
    const issues = validateDeckState({
      mainDeck: [mainCard, dragonCard],
      evolveDeck: [],
      leaderCards: [royalLeaderCard, witchLeaderCard],
      tokenDeck: [],
    }, crossoverRule);

    expect(issues).toEqual(
      expect.arrayContaining([
        { code: 'invalid-rule', deck: 'main', cardId: dragonCard.id },
      ])
    );
  });

  it('builds readable validation messages for export blocking issues', () => {
    const messages = getDeckValidationMessages({
      mainDeck: [mainCard, variantMainCard, { ...variantMainCard, id: 'BP01-100' }, { ...variantMainCard, id: 'BP01-101' }],
      evolveDeck: [],
      leaderCards: [],
      tokenDeck: [],
    }, constructedRoyalRule);

    expect(messages).toEqual(
      expect.arrayContaining([
        { id: 'deckBuilder.validation.mainDeckTooSmall', params: { actual: 4, expected: 40 } },
        { id: 'deckBuilder.validation.invalidLeaderCount', params: { format: 'constructed', actual: 0, expected: 1 } },
        { id: 'deckBuilder.validation.tooManyCopies', params: { deckI18nKey: 'deckBuilder.deckArea.mainDeck', cardName: 'Main Card', actual: 4, expected: 3 } },
      ])
    );
  });

  it('reports ability-based copy limit overruns with the effective limit', () => {
    const messages = getDeckValidationMessages({
      mainDeck: Array.from({ length: 7 }, (_, index) => ({
        ...rapidFireCard,
        id: `BP11-RF-${index + 1}`,
      })),
      evolveDeck: [],
      leaderCards: [royalLeaderCard, witchLeaderCard],
      tokenDeck: [],
    }, crossoverRule);

    expect(messages).toEqual(
      expect.arrayContaining([
        { id: 'deckBuilder.validation.mainDeckTooSmall', params: { actual: 7, expected: 40 } },
        { id: 'deckBuilder.validation.tooManyCopies', params: { deckI18nKey: 'deckBuilder.deckArea.mainDeck', cardName: 'ラピッドファイア', actual: 7, expected: 6 } },
      ])
    );
  });

  it('reports banned and limited policy cards with readable messages', () => {
    const messages = getDeckValidationMessages({
      mainDeck: [
        bannedConstructedCard,
        limitedConstructedDragonCard,
        { ...limitedConstructedDragonCard, id: 'BP15-P14' },
      ],
      evolveDeck: [],
      leaderCards: [dragonLeaderCard],
      tokenDeck: [],
    }, constructedDragonRule);

    expect(messages).toEqual(
      expect.arrayContaining([
        { id: 'deckBuilder.validation.mainDeckTooSmall', params: { actual: 3, expected: 40 } },
        { id: 'deckBuilder.validation.banned', params: { cardName: 'リザードランナー アンドゥー', format: 'constructed' } },
        { id: 'deckBuilder.validation.limited', params: { cardName: '烈絶の崇拝者', format: 'constructed', actual: 2 } },
      ])
    );

    const crossoverMessages = getDeckValidationMessages({
      mainDeck: [bannedCrossoverMainCard],
      evolveDeck: [bannedCrossoverEvolveCard],
      leaderCards: [],
      tokenDeck: [],
    }, crossoverBishopWitchRule);

    expect(crossoverMessages).toEqual(
      expect.arrayContaining([
        { id: 'deckBuilder.validation.banned', params: { cardName: 'セイントタイガー', format: 'crossover' } },
      ])
    );
    expect(crossoverMessages.filter(message => message.id === 'deckBuilder.validation.banned')).toHaveLength(1);
  });

  describe('Cutthroat Rule', () => {
    it('limits other cards to 1 copy if Cutthroat is in the Main Deck', () => {
      const deckState = {
        mainDeck: [cutthroatCard, mainCard],
        evolveDeck: [],
        leaderCards: [],
        tokenDeck: [],
      };
      // Adding a second copy of mainCard should be blocked
      expect(canAddCardToDeckState(mainCard, 'main', deckState)).toBe(false);
    });

    it('limits other cards to 1 copy if Cutthroat is in the Evolve Deck', () => {
      const deckState = {
        mainDeck: [mainCard],
        evolveDeck: [cutthroatEvolveCard],
        leaderCards: [],
        tokenDeck: [],
      };
      // Corrected Specification: Evolve version does NOT trigger the rule
      expect(canAddCardToDeckState(mainCard, 'main', deckState)).toBe(true);
    });

    it('does not trigger the rule if card name is only a substring match', () => {
      const deckState = {
        mainDeck: [fakeCutthroatCard],
        evolveDeck: [],
        leaderCards: [],
        tokenDeck: [],
      };
      // Substring trigger name should NOT trigger the rule
      expect(canAddCardToDeckState(mainCard, 'main', deckState)).toBe(true);
    });

    it('still allows up to 3 copies of Cutthroat itself', () => {
      const deckState = {
        mainDeck: [cutthroatCard, { ...cutthroatCard, id: 'BP19-110-V2' }],
        evolveDeck: [],
        leaderCards: [],
        tokenDeck: [],
      };
      expect(canAddCardToDeckState(cutthroatCard, 'main', deckState)).toBe(true);
    });

    it('sanitizes imported deck state with Cutthroat rule', () => {
      const importedDeck = {
        mainDeck: [cutthroatCard, mainCard, { ...mainCard, id: 'ID2' }],
        evolveDeck: [evolveCard, { ...evolveCard, id: 'ID3' }],
        leaderCards: [],
        tokenDeck: [],
      };
      const catalog = [cutthroatCard, mainCard, evolveCard];
      
      const sanitized = sanitizeImportedDeckState(importedDeck, catalog);
      
      // mainCard should be limited to 1 in main
      expect(sanitized.mainDeck.filter(c => getDisplayDedupKey(c) === getDisplayDedupKey(mainCard))).toHaveLength(1);
      // evolveCard should be limited to 1 in evolve
      expect(sanitized.evolveDeck.filter(c => getDisplayDedupKey(c) === getDisplayDedupKey(evolveCard))).toHaveLength(1);
    });
  });
});


describe('card addition progress', () => {
  const empty = { mainDeck: [], evolveDeck: [], leaderCards: [], tokenDeck: [] };
  it('counts alternate printings with the same identity, separately in each section', () => {
    expect(getCardAdditionProgress(mainCard, 'main', { ...empty, mainDeck: [mainCard, variantMainCard] })).toEqual({ count: 2, limit: 3 });
    expect(getCardAdditionProgress(mainCard, 'evolve', { ...empty, mainDeck: [mainCard] })).toEqual({ count: 0, limit: 3 });
  });
  it('uses the same global and intrinsic limits as the add guard', () => {
    const state = { ...empty, mainDeck: [{ ...mainCard, name: '機鋒の咎人・カットスロート' }, mainCard] };
    expect(getCardAdditionProgress(mainCard, 'main', state)).toEqual({ count: 1, limit: 1 });
    expect(canAddCardToDeckState(mainCard, 'main', state)).toBe(false);
    expect(getCardAdditionProgress({ ...witchCard, name: 'ラピッドファイア', type: 'スペル' }, 'main', empty)).toEqual({ count: 0, limit: 6 });
  });
  it('uses leader slot capacity and does not invent a token copy limit', () => {
    expect(getCardAdditionProgress(mainCard, 'leader', { ...empty, leaderCards: [mainCard] })).toEqual({ count: 1, limit: 1 });
    expect(getCardAdditionProgress(mainCard, 'token', { ...empty, tokenDeck: [mainCard] })).toEqual({ count: 1, limit: null });
  });
});

describe('restriction precedence and accepted import state', () => {
  const empty = { mainDeck: [], evolveDeck: [], leaderCards: [], tokenDeck: [] };
  it('keeps banned cards at zero with Cutthroat, including validation and import', () => {
    const state = { ...empty, mainDeck: [cutthroatCard] };
    expect(getCardAdditionProgress(bannedConstructedCard, 'main', state, constructedDragonRule)).toEqual({ count: 0, limit: 0 });
    expect(canAddCardToDeckState(bannedConstructedCard, 'main', state, constructedDragonRule)).toBe(false);
    const illegal = { ...state, mainDeck: [cutthroatCard, bannedConstructedCard] };
    expect(validateDeckState(illegal, constructedDragonRule)).toContainEqual(expect.objectContaining({ code: 'too-many-copies', cardId: bannedConstructedCard.id, expected: 0, restrictionSource: 'policy-banned' }));
    expect(sanitizeImportedDeckState(illegal, [cutthroatCard, bannedConstructedCard], constructedDragonRule).mainDeck).toEqual([cutthroatCard]);
  });
  it('does not apply a trigger removed by title rules', () => {
    const card = { ...mainCard, title: 'Allowed title' };
    const rule = { ...constructedRoyalRule, identityType: 'title' as const, selectedTitle: 'Allowed title' };
    const state = { ...empty, mainDeck: [cutthroatCard, card, card] };
    expect(sanitizeImportedDeckState(state, [cutthroatCard, card], rule).mainDeck).toEqual([card, card]);
  });
  it('does not apply a trigger discarded beyond the main deck capacity', () => {
    const state = { ...empty, mainDeck: [...Array.from({ length: 50 }, (_, index) => ({ ...mainCard, id: `UNIQUE-${index}`, name: `Unique ${index}` })), cutthroatCard], evolveDeck: [evolveCard, evolveCard] };
    const result = sanitizeImportedDeckState(state, [cutthroatCard, evolveCard]);
    expect(result.mainDeck).toHaveLength(50);
    expect(result.evolveDeck).toHaveLength(2);
    expect(validateDeckState(result).filter(issue => issue.code === 'too-many-copies')).toEqual([]);
  });
  it.each(['main', 'evolve'] as const)('disables additions to a full %s deck even below the per-card limit', section => {
    const card = section === 'main' ? mainCard : evolveCard;
    const state = { ...empty, [section === 'main' ? 'mainDeck' : 'evolveDeck']: Array.from({ length: section === 'main' ? 50 : 10 }, (_, i) => ({ ...card, name: `Other ${i}` })) };
    expect(canAddCardToDeckState(card, section, state)).toBe(false);
  });
});

describe('crossover main-deck class requirements', () => {
  it('rejects a main deck missing either selected class, even with both leaders present', () => {
    const state = { mainDeck: Array.from({ length: 40 }, (_, index) => ({ ...(index === 0 ? neutralCard : mainCard), name: `Unique ${index}` })), evolveDeck: [{ ...evolveCard, class: CLASS.WITCH }], leaderCards: [royalLeaderCard, witchLeaderCard], tokenDeck: [] };
    expect(validateDeckState(state, crossoverRule)).toContainEqual({ code: 'invalid-crossover-main-classes', deck: 'main' });
    expect(getDeckValidationMessages(state, crossoverRule)).toContainEqual({ id: 'deckBuilder.validation.crossoverMainClassesInclude', params: { firstClass: 'ロイヤル', secondClass: 'ウィッチ' } });
    expect(validateDeckState({ ...state, mainDeck: [...state.mainDeck, witchCard] }, crossoverRule).some(issue => issue.code === 'invalid-crossover-main-classes')).toBe(false);
  });
});


describe('import catalog indexing', () => {
  it('scans unrelated catalog entries at most once across every imported section and token expansion', () => {
    let reads = 0;
    const unrelated: DeckBuilderCardData = { ...mainCard, get id() { reads++; return 'UNUSED-001'; } };
    const sanitized = sanitizeImportedDeckState({ mainDeck: [mainCard], evolveDeck: [], leaderCards: [], tokenDeck: [] }, [mainCard, unrelated]);
    expect(sanitized.mainDeck).toEqual([mainCard]);
    expect(reads).toBeLessThanOrEqual(1);
  });
});


describe('batch import sanitization', () => {
  it('keeps copy counts and deck-wide restrictions separate between calls', () => {
    const trigger = { ...mainCard, id: 'CUT-001', name: '機鋒の咎人・カットスロート' };
    const sanitize = createImportedDeckSanitizer([trigger, mainCard]);
    const restricted = sanitize({ mainDeck: [trigger, mainCard, mainCard, mainCard] });
    expect(restricted.mainDeck).toEqual([trigger, mainCard]);
    const normal = sanitize({ mainDeck: [mainCard, mainCard, mainCard] });
    expect(normal.mainDeck).toEqual([mainCard, mainCard, mainCard]);
    normal.mainDeck.pop();
    expect(sanitize({ mainDeck: [mainCard, mainCard, mainCard] }).mainDeck).toHaveLength(3);
  });

  it('preserves last-ID-wins resolution and complete details with frozen catalog inputs', () => {
    const complete = { ...mainCard, ability_text: 'Canonical ability', faces: [{ side: 'back', name: 'Back', ability_text: 'Back ability' }] };
    const catalog = [mainCard, complete];
    Object.freeze(catalog);
    Object.freeze(complete);
    Object.freeze(complete.faces);
    const sanitize = createImportedDeckSanitizer(catalog);
    const restored = sanitize({ mainDeck: [{ ...mainCard, ability_text: 'Old ability' }] });
    expect(restored.mainDeck[0]).toBe(complete);
    expect(restored.mainDeck[0].faces).toEqual(complete.faces);
  });

  it('keeps external card fallback with an empty catalog', () => {
    const sanitize = createImportedDeckSanitizer([]);
    expect(sanitize({ mainDeck: [mainCard] }).mainDeck).toEqual([mainCard]);
  });
});

import { buildEvents, parseRounds, parsePlayers } from './ParseTenhouJsonReplay';
import { convertTenhouTilesToIndex } from './TileConversions';
import { ALL_TILES_REMAINING } from '../Constants';
import { analyzeDiscardEfficiency } from './ParseTenhouReplay';

// A synthetic round: seat 1 pons seat 0's discard, then seat 2 discards by tsumogiri.
const round = [
    [0, 0, 0],
    [25000, 25000, 25000, 25000],
    [41],
    [],
    [11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24],
    [25],
    [11],
    [11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24],
    ["p111111"],
    [31],
    [11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24],
    [33],
    [60],
    [11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24],
    [45],
    [45],
    ["和了", [0, 0, 0, 0], [0, 0, 0, "0符0飜0点"]],
];

test('pon and tsumogiri are read in turn order', () => {
    expect(buildEvents(round)).toEqual([
        { type: 'draw', who: 0, tile: 25 },
        { type: 'discard', who: 0, tile: 11, tsumogiri: false, riichi: false },
        { type: 'call', who: 1, meld: 'p111111' },
        { type: 'discard', who: 1, tile: 31, tsumogiri: false, riichi: false },
        { type: 'draw', who: 2, tile: 33 },
        { type: 'discard', who: 2, tile: null, tsumogiri: true, riichi: false },
        { type: 'draw', who: 3, tile: 45 },
        { type: 'discard', who: 3, tile: 45, tsumogiri: false, riichi: false },
    ]);
});

test('riichi discards are flagged', () => {
    const riichiRound = [...round];
    riichiRound[6] = ['r11'];
    const events = buildEvents(riichiRound);
    expect(events[1]).toEqual({ type: 'discard', who: 0, tile: 11, tsumogiri: false, riichi: true });
});

test('log helpers read the rounds and names', () => {
    const text = JSON.stringify({ name: ['a', 'b', 'c', 'd'], log: [round] });
    expect(parseRounds(text)).toHaveLength(1);
    expect(parsePlayers(null, text)).toEqual(['a', 'b', 'c', 'd']);
});

describe('tile codes', () => {
    it('keeps normal fives separate from red fives', () => {
        // Tenhou ids: 16/52/88 are the red fives, the other copies are normal fives.
        expect(convertTenhouTilesToIndex([16, 17, 52, 53, 88, 89])).toEqual([0, 5, 10, 15, 20, 25]);
    });
});

describe('discard efficiency', () => {
    it('finds acceptance for discarding a red five', () => {
        // Hand 2m2m2m 4m4m 0m(red 5m) 7m8m9m with the remaining tiles unknown.
        let hand = Array(38).fill(0);
        hand[2] = 3; hand[4] = 2; hand[0] = 1; hand[7] = 1; hand[8] = 1; hand[9] = 1;
        let remainingTiles = ALL_TILES_REMAINING.slice();
        let captured = [];
        let turn = { addEfficiencyMessage: (...args) => captured.push(args) };

        analyzeDiscardEfficiency(t => t, hand, 0, remainingTiles, turn);

        expect(captured.length).toBe(1);
        expect(captured[0][2].tiles.length).toBeGreaterThan(0);
    });
});

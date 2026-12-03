import { ALL_TILES_REMAINING, ROUND_PARAMETERS } from '../Constants';
import { convertHandToTenhouString } from './HandConversions';
import { convertTenhouTilesToIndex, getTileAsText, convertIndexesToTenhouTiles } from './TileConversions';
import calculateMinimumShanten, { calculateStandardShanten } from './ShantenCalculator';
import { analyzeDiscardEfficiency, analyzeDiscardSafety, padHand } from './ParseTenhouReplay';
import ReplayTurn from '../models/ReplayTurn';
import LocalizedMessage from '../models/LocalizedMessage';
import Player from '../models/Player';

/*
 * Parser for Tenhou-6 style JSON logs, as exported by Mahjong Soul's game record download.
 *
 * Layout of a log (`log` array), one entry per round:
 *   [0] [kyoku, honba, riichi sticks]
 *   [1] points for each seat
 *   [2] dora indicators
 *   [3] ura dora indicators
 *   [4 + 3p] starting hand of seat p
 *   [5 + 3p] incoming actions of seat p: plain tile = draw, "c"/"p"/"m" = call, "a"/"k" = kan
 *   [6 + 3p] outgoing actions of seat p: tile = discard, 60 = tsumogiri, "rXX" = riichi discard,
 *            0 = placeholder after a daiminkan, "a"/"k" = kan
 *   [16]     result: ["和了", ...] (agari) or ["流局", ...] (ryuukyoku)
 *
 * Tile codes are two digits: 11-19 manzu, 21-29 pinzu, 31-39 souzu, 41-47 honors, 51-53 red fives.
 */

/**
 * Converts a Tenhou-6 tile code into this project's tile index.
 * @param {number} code The two-digit tile code.
 * @returns {TileIndex} The tile index.
 */
function codeToIndex(code) {
    let red = { 51: 16, 52: 52, 53: 88 };
    let id;

    if (red[code] !== undefined) {
        id = red[code];
    } else {
        let suit = Math.floor(code / 10);
        let number = code % 10;
        let type = suit === 4 ? 27 + (number - 1) : (suit - 1) * 9 + (number - 1);
        // Copy 0 of a five is the red one, so normal fives use copy 1.
        let isNormalFive = number === 5 && suit < 4;
        id = type * 4 + (isNormalFive ? 1 : 0);
    }

    return convertTenhouTilesToIndex(id);
}

/**
 * Returns the tile codes contained in a call or kan string, with the action letter removed.
 * @param {string} meld For example "c171618" or "47k474747".
 * @returns {number[]} The tile codes.
 */
function getMeldCodes(meld) {
    let digits = meld.replace(/[a-z]/g, '');
    let codes = [];
    for (let i = 0; i < digits.length; i += 2) {
        codes.push(parseInt(digits.substr(i, 2), 10));
    }
    return codes;
}

/**
 * Returns the seat that a call was made from, given the seat making the call.
 * Chii always comes from the previous seat. For pon and kan the letter's position gives the direction.
 * @param {string} meld The call string.
 * @param {number} caller The seat making the call.
 * @returns {number} The seat the called tile came from.
 */
function getCallSource(meld, caller) {
    let letter = meld.search(/[pmc]/);
    if (meld.charAt(letter) === 'c') {
        return (caller + 3) % 4;
    }

    // Position of the letter: 0 = kamicha, 2 = toimen, 4 or 6 = shimocha.
    let offset = { 0: 3, 2: 2, 4: 1, 6: 1 }[letter];
    return (caller + offset) % 4;
}

/**
 * Checks whether a value in an incoming list is a call.
 * @param {*} value The entry to check.
 */
function isCall(value) {
    return typeof value === 'string' && /[pmc]/.test(value);
}

/**
 * Turns a round's action lists into an ordered list of events.
 * @param {Array} round One round from the log.
 * @returns {Object[]} The events, in order.
 */
export function buildEvents(round) {
    let incoming = [];
    let outgoing = [];
    for (let p = 0; p < 4; p++) {
        incoming.push(round[5 + 3 * p] || []);
        outgoing.push(round[6 + 3 * p] || []);
    }

    let idx = [0, 0, 0, 0];
    let odx = [0, 0, 0, 0];
    let events = [];
    let seat = round[0][0] % 4;
    let skipIncoming = false;

    // Each turn reads one incoming item (draw or call) and one outgoing item (discard, kan, or placeholder).
    for (let guard = 0; guard < 10000; guard++) {
        let s = seat;

        if (!skipIncoming) {
            let inc = incoming[s][idx[s]];
            if (inc === undefined) break;
            idx[s]++;

            if (isCall(inc)) {
                events.push({ type: 'call', who: s, meld: inc });
            } else {
                events.push({ type: 'draw', who: s, tile: inc });
            }
        }
        skipIncoming = false;

        let o = outgoing[s][odx[s]];
        if (o === undefined) break;
        odx[s]++;

        if (o === 0) {
            // Placeholder after a daiminkan. The seat draws a replacement tile next.
            continue;
        }

        // Kan strings have the letter after the first tile, for example "47k474747", so search the whole string.
        if (typeof o === 'string' && /[ak]/.test(o)) {
            events.push({ type: 'call', who: s, meld: o });
            continue;
        }

        let riichi = false;
        let token = o;
        if (typeof token === 'string' && token.charAt(0) === 'r') {
            riichi = true;
            token = token.substr(1);
        }

        let tsumogiri = Number(token) === 60;
        events.push({ type: 'discard', who: s, tile: tsumogiri ? null : Number(token), tsumogiri: tsumogiri, riichi: riichi });

        // Check whether another seat calls this discard. Pon and kan take priority over chii.
        let caller = null;
        for (let pass = 0; pass < 2 && !caller; pass++) {
            for (let q = 0; q < 4; q++) {
                if (q === s) continue;
                let inc = incoming[q][idx[q]];
                if (!isCall(inc) || getCallSource(inc, q) !== s) continue;
                let isChii = inc.charAt(0) === 'c';
                if (pass === 0 && isChii) continue;
                if (pass === 1 && !isChii) continue;
                caller = q;
                break;
            }
        }

        if (caller !== null) {
            events.push({ type: 'call', who: caller, meld: incoming[caller][idx[caller]] });
            idx[caller]++;
            seat = caller;
            skipIncoming = true;
        } else {
            seat = (s + 1) % 4;
        }
    }

    return events;
}

/**
 * Creates the analysis for one round.
 * @param {Function} t The i18next translation function.
 * @param {Array} round One round from the log.
 * @param {number} player The index of the player to analyze, between 0 and 3.
 * @returns {ReplayTurn[]} An array of turns.
 */
export function parseRound(t, round, player) {
    let remainingTiles = ALL_TILES_REMAINING.slice();
    let players = [];

    for (let p = 0; p < 4; p++) {
        let hand = Array(38).fill(0);
        for (let code of round[4 + 3 * p]) {
            hand[codeToIndex(code)]++;
        }
        players.push(new Player(hand));
    }

    for (let j = 0; j < players[player].hand.length; j++) {
        remainingTiles[j] = Math.max(remainingTiles[j] - players[player].hand[j], 0);
    }

    let doraIndicators = round[2].map(codeToIndex);
    let revealedDora = 0;
    let dora = doraIndicators[0];
    if (dora !== undefined) {
        remainingTiles[dora]--;
        revealedDora = 1;
    }

    let turns = [];
    let lastDraw = [-1, -1, -1, -1];
    let currentTurn = new ReplayTurn(players[player].hand.slice());

    currentTurn.message.appendLocalizedMessage("analyzer.startingHand",
        {
            hand: convertHandToTenhouString(players[player].hand),
            count: calculateMinimumShanten(players[player].hand),
            dora: convertIndexesToTenhouTiles(dora)
        }
    );

    currentTurn.message.appendLineBreak();

    let events = buildEvents(round);

    for (let event of events) {
        let who = event.who;

        if (event.type === 'draw') {
            let index = codeToIndex(event.tile);
            players[who].hand[index]++;
            lastDraw[who] = index;

            if (who === player) {
                currentTurn.tileDrawn(t, players[player], index);
                remainingTiles[index]--;
            }
            continue;
        }

        if (event.type === 'discard') {
            let index = event.tsumogiri ? lastDraw[who] : codeToIndex(event.tile);

            if (event.riichi) {
                if (who !== player) {
                    let shanten = calculateMinimumShanten(padHand(players[player].hand.slice()));
                    currentTurn.riichiDeclared(who, shanten);
                }
                players[who].riichiTile = -2;
            }

            if (who === player) {
                analyzeDiscardEfficiency(t, players[player].hand, index, remainingTiles, currentTurn);
                analyzeDiscardSafety(t, players[player].hand, index, players, remainingTiles, currentTurn);
                currentTurn.copyFrom(players[player]);
                turns.push(currentTurn);
                currentTurn = new ReplayTurn();
            }

            players[who].discardTile(index);

            for (let i = 0; i < players.length; i++) {
                if (players[i].isInRiichi()) {
                    players[i].discardsAfterRiichi.push(index);
                }
            }

            if (who !== player) {
                remainingTiles[index]--;
            }
            continue;
        }

        if (event.type === 'call') {
            let kind = event.meld.match(/[a-z]/)[0];
            let codes = getMeldCodes(event.meld);
            let indexes = codes.map(codeToIndex);
            let calledTiles;

            if (kind === 'a') {
                // Closed kan: all four tiles come from the hand.
                calledTiles = indexes;
            } else if (kind === 'k') {
                // Added kan: only the added tile leaves the hand.
                let added = codes[event.meld.indexOf('k') / 2];
                calledTiles = [codeToIndex(added)];
            } else {
                // Chii, pon or daiminkan: the caller holds all but the called tile.
                let counts = players[who].hand.slice();
                let called = null;
                let own = [];
                for (let index of indexes) {
                    if (counts[index] > 0) {
                        counts[index]--;
                        own.push(index);
                    } else if (called === null) {
                        called = index;
                    }
                }
                if (called === null) called = own.shift();
                calledTiles = [called, ...own];
            }

            if (kind === 'a' || kind === 'k' || kind === 'm') {
                // A new dora indicator is revealed when a kan is made.
                if (revealedDora < doraIndicators.length) {
                    let newDora = doraIndicators[revealedDora];
                    revealedDora++;
                    remainingTiles[newDora]--;
                    currentTurn.message.appendLocalizedMessage("analyzer.kandora", { tile: getTileAsText(t, newDora) });
                }
            }

            let baseShanten = 0;

            if (who !== player) {
                for (let i = 1; i < calledTiles.length; i++) {
                    remainingTiles[calledTiles[i]]--;
                }
            } else {
                baseShanten = calculateStandardShanten(players[player].hand);
            }

            players[who].callTiles(calledTiles);

            if (who === player) {
                currentTurn.hand = players[player].hand.slice();
                currentTurn.message.appendLocalizedMessage("analyzer.call", { tile: getTileAsText(t, calledTiles[0]), meld: convertIndexesToTenhouTiles(calledTiles), hand: convertHandToTenhouString(players[player].hand) });
                let newShanten = calculateStandardShanten(padHand(players[player].hand));
                if (newShanten >= baseShanten) {
                    currentTurn.message.appendLocalizedMessage("analyzer.callSameShanten");
                }
                currentTurn.message.appendLineBreak();
            }
            continue;
        }
    }

    let result = round[16] || [];
    if (result[0] === '和了') {
        let winner = result[2][0];
        if (currentTurn.hand.length === 0) currentTurn.hand = turns[turns.length - 1].hand.slice();
        currentTurn.message.appendLocalizedMessage("analyzer.win", { number: winner });
    } else {
        if (currentTurn.hand.length === 0) currentTurn.hand = turns[turns.length - 1].hand.slice();
        currentTurn.message.appendLocalizedMessage("analyzer.ryuukyoku");
    }
    turns.push(currentTurn);

    return turns;
}

/**
 * Parses the log and returns its rounds.
 * @param {string} replayText The JSON log text.
 * @returns {Array[]} The rounds in the log.
 */
export function parseRounds(replayText) {
    let json = JSON.parse(replayText);
    return json.log || [];
}

/**
 * Returns the player names from the log.
 * @param {Function} t The i18next translation function.
 * @param {string} replayText The JSON log text.
 * @returns {string[]} The player names.
 */
export function parsePlayers(t, replayText) {
    let json = JSON.parse(replayText);
    return json.name || [0, 1, 2, 3];
}

/**
 * Creates round names from the round data.
 * @param {Array[]} rounds The rounds in the log.
 * @returns {LocalizedMessage[]} The round names.
 */
export function parseRoundNames(rounds) {
    return rounds.map((round) => {
        let kyoku = round[0][0];
        let honba = round[0][1];
        let roundName = ROUND_PARAMETERS[kyoku];

        return new LocalizedMessage("roundName", { wind: roundName.wind, number: roundName.number, repeats: honba });
    });
}

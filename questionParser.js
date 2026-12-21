const mammoth = require('mammoth');
const { PDFParse } = require('pdf-parse');

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

function letterToIndex(letter) {
    if (!letter) return -1;
    const upper = letter.trim().toUpperCase();
    return OPTION_LETTERS.indexOf(upper);
}

/**
 * 從上傳的檔案 Buffer 抽取純文字
 */
async function extractTextFromFile(buffer, originalname = '', mimetype = '') {
    const ext = (originalname.split('.').pop() || '').toLowerCase();

    if (ext === 'docx' || mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        const result = await mammoth.extractRawText({ buffer });
        return result.value || '';
    }

    if (ext === 'pdf' || mimetype === 'application/pdf') {
        const parser = new PDFParse({ data: buffer });
        try {
            const result = await parser.getText();
            return result.text || '';
        } finally {
            await parser.destroy();
        }
    }

    // .txt, .md, .csv 等純文字格式
    return buffer.toString('utf8');
}

/**
 * 從文字尾端嘗試擷取統一解答區 (例如: "解答：1.A 2.C 3.(B)" 或 "1. C\n2. B")
 */
function extractAnswerKeyMap(text) {
    const answerMap = new Map();
    const keySectionMatch = text.match(/(?:^|\n)\s*(?:參考答案|標準答案|正確答案|解答|答案|Answer\s*Key)\s*[:：]?\s*\n?([\s\S]{3,})$/i);
    if (!keySectionMatch) return { answerMap, bodyText: text };

    const keySection = keySectionMatch[1];
    const pairRegex = /(\d{1,3})\s*[\.\、\)\s:：]+\s*[\(\（\[]?\s*([A-Fa-f])\s*[\)\）\]]?/g;
    let match;
    let count = 0;
    while ((match = pairRegex.exec(keySection)) !== null) {
        const qNum = parseInt(match[1], 10);
        const ansIdx = letterToIndex(match[2]);
        if (qNum > 0 && ansIdx >= 0) {
            answerMap.set(qNum, ansIdx);
            count++;
        }
    }

    // 只有當抓到至少 2 題的對應解答時，才認定這段是獨立解答區並將其從題目本文切除
    if (count >= 2) {
        return {
            answerMap,
            bodyText: text.slice(0, keySectionMatch.index).trim()
        };
    }
    return { answerMap: new Map(), bodyText: text };
}

/**
 * 嘗試從單一題目區塊抽取出題幹、選項與答案
 */
function parseSingleBlock(blockText, fallbackIndex, answerMap) {
    let text = blockText.replace(/\r/g, '').trim();
    if (!text) return null;

    let detectedAnswer = -1;
    let explicitQNum = null;

    // 1. 檢查題首是否有預先標註的答案，例如 "(C) 1. 題目..." 或 "[C] 1、題目..."
    const leadingAnsMatch = text.match(/^\s*[\(\（\[]\s*([A-Fa-f])\s*[\)\）\]]\s*(?=\d{1,3}\s*[\.\、\)])/);
    if (leadingAnsMatch) {
        detectedAnswer = letterToIndex(leadingAnsMatch[1]);
        text = text.slice(leadingAnsMatch[0].length).trim();
    }

    // 2. 擷取題號，例如 "1. ", "1、", "第1題"
    const qNumMatch = text.match(/^(?:第\s*)?(\d{1,3})\s*(?:題|[\.\、\)])\s*/);
    if (qNumMatch) {
        explicitQNum = parseInt(qNumMatch[1], 10);
        text = text.slice(qNumMatch[0].length).trim();
    }

    // 3. 檢查題尾或區塊內是否有明確答案標記，例如 "答案：(C)"、"解答: B"、"Ans: A"
    const trailingAnsRegex = /(?:^|\n|\s)(?:正確答案|參考答案|標準答案|答案|解答|Ans(?:wer)?)\s*[:：]?\s*[\(\（\[]?\s*([A-Fa-f])\s*[\)\）\]]?\s*$/i;
    const trailingMatch = text.match(trailingAnsRegex);
    if (trailingMatch) {
        detectedAnswer = letterToIndex(trailingMatch[1]);
        text = text.slice(0, trailingMatch.index).trim();
    }

    // 4. 找出選項切分點：(A) / （A） / [A] / A. / A、 / A)
    // 注意：A. 這種形式前面必須是換行或空白，避免誤切英文單字
    const optionMarkerRegex = /(?:^|[\s\n])([\(\（\[]?\s*([A-Fa-f])\s*(?:[\)\）\]]|[\.\、\)]))\s+/g;
    const markers = [];
    let m;
    while ((m = optionMarkerRegex.exec(text)) !== null) {
        const fullMatch = m[0];
        const markerToken = m[1];
        const letter = m[2].toUpperCase();
        // 計算選項標記實際開始的位置（跳過前導空白/換行）
        const leadingSpaceLen = fullMatch.indexOf(markerToken);
        const startPos = m.index + leadingSpaceLen;
        const contentStartPos = m.index + fullMatch.length;
        markers.push({ letter, startPos, contentStartPos });
    }

    // 篩選出從 A 開始連續遞增的選項序列 (A, B, C, D...)
    const firstAIdx = markers.findIndex(item => item.letter === 'A');
    if (firstAIdx === -1) return null;

    const validMarkers = [];
    let expectedIdx = 0;
    for (let i = firstAIdx; i < markers.length; i++) {
        if (markers[i].letter === OPTION_LETTERS[expectedIdx]) {
            validMarkers.push(markers[i]);
            expectedIdx++;
        }
    }

    if (validMarkers.length < 2) return null;

    const questionBody = text.slice(0, validMarkers[0].startPos).trim();
    if (!questionBody) return null;

    const options = [];
    for (let i = 0; i < validMarkers.length; i++) {
        const start = validMarkers[i].contentStartPos;
        const end = i + 1 < validMarkers.length ? validMarkers[i + 1].startPos : text.length;
        let optText = text.slice(start, end).replace(/\s+/g, ' ').trim();
        // 若最後一個選項尾端不小心黏到「答案：X」也清除
        if (i === validMarkers.length - 1) {
            const inlineAns = optText.match(/\s*(?:正確答案|答案|解答|Ans(?:wer)?)\s*[:：]\s*[\(\（\[]?\s*([A-Fa-f])\s*[\)\）\]]?$/i);
            if (inlineAns) {
                if (detectedAnswer === -1) detectedAnswer = letterToIndex(inlineAns[1]);
                optText = optText.slice(0, inlineAns.index).trim();
            }
        }
        options.push(`(${OPTION_LETTERS[i]}) ${optText}`);
    }

    // 若題內沒標答案，從尾端統一解答表查詢
    if (detectedAnswer === -1 && explicitQNum && answerMap.has(explicitQNum)) {
        detectedAnswer = answerMap.get(explicitQNum);
    }

    if (detectedAnswer < 0 || detectedAnswer >= options.length) {
        return null;
    }

    const finalNum = fallbackIndex + 1;
    return {
        id: finalNum,
        type: 'multiple_choice',
        question: `${finalNum}. ${questionBody.replace(/\s+/g, ' ').trim()}`,
        options,
        answer: detectedAnswer
    };
}

/**
 * 第一階段：使用本地規則 (Regex) 嘗試將純文字考卷轉為選擇題陣列
 */
function parseQuestionsWithRegex(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];

    const normalized = rawText.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trim();
    if (!normalized) return [];

    const { answerMap, bodyText } = extractAnswerKeyMap(normalized);

    // 依題號起始行切分區塊 (支援行首可有預標答案如 "(C) 1. ")
    const splitRegex = /(?=(?:^|\n)\s*(?:[\(\（\[]\s*[A-Fa-f]\s*[\)\）\]]\s*)?(?:第\s*)?\d{1,3}\s*(?:題|[\.\、\)])\s*)/g;
    const rawBlocks = bodyText.split(splitRegex).map(b => b.trim()).filter(Boolean);

    if (rawBlocks.length === 0) return [];

    const parsed = [];
    for (let i = 0; i < rawBlocks.length; i++) {
        const q = parseSingleBlock(rawBlocks[i], parsed.length, answerMap);
        if (q) {
            parsed.push(q);
        }
    }

    // 若拆出多個題號區塊，但成功解析比例太低（代表格式複雜或不規則），寧可回傳空陣列交給 AI 保底
    if (rawBlocks.length >= 3 && parsed.length < Math.ceil(rawBlocks.length * 0.6)) {
        return [];
    }

    return parsed;
}

/**
 * 標準化並驗證題庫陣列結構
 */
function normalizeQuestions(items) {
    if (!Array.isArray(items) || items.length === 0) return [];

    const result = [];
    for (let i = 0; i < items.length; i++) {
        const q = items[i];
        if (!q || typeof q.question !== 'string' || !Array.isArray(q.options) || q.options.length < 2) {
            continue;
        }
        const ans = typeof q.answer === 'number' ? q.answer : parseInt(q.answer, 10);
        if (Number.isNaN(ans) || ans < 0 || ans >= q.options.length) {
            continue;
        }

        const cleanQ = q.question.replace(/^\d+[\.\、\s]+/, '').trim();
        const formattedOptions = q.options.map((opt, optIdx) => {
            const cleanOpt = String(opt).replace(/^[\(\（\[]?[A-Fa-f][\)\）\]\.\、]?\s*/, '').trim();
            const label = OPTION_LETTERS[optIdx] || String(optIdx + 1);
            return `(${label}) ${cleanOpt}`;
        });

        const num = result.length + 1;
        result.push({
            id: num,
            type: 'multiple_choice',
            question: `${num}. ${cleanQ}`,
            options: formattedOptions,
            answer: ans
        });
    }
    return result;
}

/**
 * 第二階段：當本地規則無法解析時，呼叫 Gemini API 進行智慧結構化解析
 */
async function parseQuestionsWithGemini({ rawText, fileBuffer, mimeType, apiKey }) {
    if (!apiKey) {
        throw new Error('缺少 Gemini API Key');
    }

    const prompt = `你是一個專業的考卷題庫解析助手。請將我提供的檔案或文字內容中的所有「選擇題」抽取出來，並嚴格輸出為 JSON 陣列格式。

每題格式必須完全符合：
{
  "question": "題目內容（不要包含選項）",
  "options": ["選項A內容", "選項B內容", "選項C內容", "選項D內容"],
  "answer": 0
}

規則：
1. "answer" 必須是正確答案在 options 陣列中的數字索引（0 代表第一個選項 A，1 代表 B，2 代表 C，3 代表 D）。
2. 若題目原本有寫題號或選項開頭的 (A) (B) 等標記，請保留乾淨的題目與選項文字即可（可省略前綴）。
3. 僅輸出有效的選擇題，若無法確定某題的正確答案，請依專業知識推斷最合理的答案或略過該題。
4. 只能回傳純 JSON 陣列，不要包含任何其他說明文字。`;

    const parts = [{ text: prompt }];

    const trimmedText = (rawText || '').trim();
    // 若是掃描版 PDF 或抽不出足夠文字，直接將 PDF / 圖片傳給 Gemini 進行多模態辨識
    if (fileBuffer && mimeType === 'application/pdf' && trimmedText.length < 40) {
        parts.push({
            inline_data: {
                mime_type: 'application/pdf',
                data: fileBuffer.toString('base64')
            }
        });
    } else if (trimmedText) {
        parts.push({ text: `以下是考卷內容：\n\n${trimmedText.slice(0, 120000)}` });
    } else {
        throw new Error('檔案中沒有可辨識的文字內容');
    }

    const candidateModels = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];
    let data = null;
    let lastErrorMsg = '';

    for (const modelName of candidateModels) {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ parts }],
                generationConfig: {
                    temperature: 0.1,
                    responseMimeType: 'application/json'
                }
            })
        });

        data = await response.json();
        if (response.ok) {
            lastErrorMsg = '';
            break;
        }

        lastErrorMsg = data?.error?.message || `HTTP ${response.status}`;
        // 若是模型不可用 / 已下線，自動嘗試下一個候選模型；若是 Key 無效或額度錯誤則直接中止
        if (!/no longer available|not found|not supported/i.test(lastErrorMsg)) {
            break;
        }
    }

    if (lastErrorMsg) {
        throw new Error(`Gemini API 呼叫失敗：${lastErrorMsg}`);
    }

    const outputText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!outputText) {
        throw new Error('Gemini API 未回傳有效內容');
    }

    let parsedJson;
    try {
        parsedJson = JSON.parse(outputText);
    } catch {
        const match = outputText.match(/\[[\s\S]*\]/);
        if (!match) throw new Error('AI 回傳的格式無法解析為 JSON 陣列');
        parsedJson = JSON.parse(match[0]);
    }

    const normalized = normalizeQuestions(parsedJson);
    if (normalized.length === 0) {
        throw new Error('AI 未能從內容中萃取出有效的選擇題');
    }
    return normalized;
}

module.exports = {
    extractTextFromFile,
    parseQuestionsWithRegex,
    parseQuestionsWithGemini,
    normalizeQuestions
};

require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const {
    extractTextFromFile,
    parseQuestionsWithRegex,
    parseQuestionsWithGemini,
    normalizeQuestions
} = require('./questionParser');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 } // 15MB 上限
});

// 解析 JSON body 與提供前端靜態檔案
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// 回報後端是否已設定預設 API Key（絕不回傳實際金鑰內容）
app.get('/api/config', (req, res) => {
    const hasDefaultApiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
    res.json({ hasDefaultApiKey });
});

// 題庫自動解析 API（支援 .json / .docx / .pdf / .txt 或純文字貼上）
app.post('/api/parse-questions', upload.single('file'), async (req, res) => {
    try {
        const file = req.file;
        const rawTextInput = (req.body?.rawText || '').trim();
        const customApiKey = (req.body?.apiKey || '').trim();
        const forceAi = req.body?.forceAi === 'true' || req.body?.forceAi === true;

        if (!file && !rawTextInput) {
            return res.status(400).json({ error: '請選擇檔案或貼上題目文字' });
        }

        // 1. 若上傳的是 .json 檔，直接解析驗證
        if (file && file.originalname.toLowerCase().endsWith('.json')) {
            const parsed = JSON.parse(file.buffer.toString('utf8'));
            const normalized = normalizeQuestions(parsed);
            if (normalized.length === 0) {
                return res.status(400).json({ error: 'JSON 格式錯誤或未包含有效選擇題（需包含 question, options, answer）' });
            }
            return res.json({
                source: 'json',
                questions: normalized,
                message: `成功讀取 JSON 題庫（共 ${normalized.length} 題）`
            });
        }

        // 2. 抽取文字內容（Word / PDF / TXT / 貼上文字）
        let extractedText = rawTextInput;
        if (file) {
            extractedText = await extractTextFromFile(file.buffer, file.originalname, file.mimetype);
        }

        // 3. 第一階段：本地規則自動解析（免費、快速）
        if (!forceAi) {
            const regexQuestions = parseQuestionsWithRegex(extractedText);
            if (regexQuestions.length > 0) {
                return res.json({
                    source: 'regex',
                    questions: regexQuestions,
                    message: `本地規則自動解析成功（共 ${regexQuestions.length} 題，未消耗 API 額度）`
                });
            }
        }

        // 4. 第二階段：規則無法解析（或教師強制使用 AI）→ 呼叫 Gemini API
        const effectiveApiKey = customApiKey || (process.env.GEMINI_API_KEY || '').trim();
        if (!effectiveApiKey) {
            return res.status(400).json({
                needsApiKey: true,
                error: '本地規則無法自動辨識此檔案格式，請輸入 Gemini API Key（或於伺服器環境變數設定預設 GEMINI_API_KEY）以進行 AI 智慧解析。'
            });
        }

        const aiQuestions = await parseQuestionsWithGemini({
            rawText: extractedText,
            fileBuffer: file ? file.buffer : null,
            mimeType: file ? file.mimetype : '',
            apiKey: effectiveApiKey
        });

        return res.json({
            source: 'gemini',
            questions: aiQuestions,
            message: `AI 智慧解析成功（共 ${aiQuestions.length} 題）`
        });
    } catch (err) {
        console.error('題庫解析失敗:', err);
        return res.status(500).json({ error: err.message || '題庫解析發生錯誤' });
    }
});

// 讀取預設題庫
const defaultQuestions = JSON.parse(fs.readFileSync(path.join(__dirname, 'db.json'), 'utf8'));
let questions = JSON.parse(JSON.stringify(defaultQuestions));
let currentQuestionIndex = 0;
let players = {};
let buzzerQueue = [];
let isBuzzerActive = false;

// 模式變數：'buzzer' (搶答模式) 或 'fast' (快速回答模式)
let currentMode = 'buzzer'; 
let isFastModeActive = false;
let fastModeStartTime = null;
let fastModeAnsweredPlayers = new Set(); 

// 紀錄教師狀態
let hasTeacher = false;
let teacherSocketId = null;

// 輔助函數：廣播當前題目狀態
function emitNewQuestion() {
    io.emit('new_question', { 
        ...questions[currentQuestionIndex], 
        mode: currentMode,
        currentIndex: currentQuestionIndex,
        total: questions.length
    });
}

io.on('connection', (socket) => {
    console.log('新使用者連線:', socket.id);

    // 新使用者一連線，同步教師狀態與目前選定模式
    socket.emit('teacher_status_update', { hasTeacher });
    socket.emit('mode_changed', { mode: currentMode });

    // 玩家加入大廳
    socket.on('join', (data) => {
        if (data.role === 'teacher') {
            if (hasTeacher) {
                data.role = 'student';
                socket.emit('system_message', '❌ 大廳已存在教師，您已被自動轉為學生身份。');
            } else {
                hasTeacher = true;
                teacherSocketId = socket.id;
                io.emit('teacher_status_update', { hasTeacher: true });
            }
        }

        players[socket.id] = { name: data.name, role: data.role, score: 0 };
        io.emit('update_players', Object.values(players));
        
        // 【修正】無論是老師還是學生，加入時若有題目就立刻傳送給他們
        if (currentQuestionIndex < questions.length) {
            socket.emit('new_question', { 
                ...questions[currentQuestionIndex], 
                mode: currentMode,
                currentIndex: currentQuestionIndex,
                total: questions.length
            });
        }
    });

    // 老師：切換互動模式
    socket.on('teacher_change_mode', (data) => {
        if (socket.id !== teacherSocketId) return;
        currentMode = data.mode;
        
        buzzerQueue = [];
        isBuzzerActive = false;
        isFastModeActive = false;
        fastModeAnsweredPlayers.clear();
        
        io.emit('mode_changed', { mode: currentMode });
        io.emit('system_message', `⚙️ 老師已將下一題模式切換為：${currentMode === 'buzzer' ? '搶答模式 🔔' : '快速回答模式 ⚡'}`);
    });

    // 老師：開始【搶答模式】倒數
    socket.on('teacher_start_buzzer', () => {
        if (socket.id !== teacherSocketId) return;
        let count = 3;
        io.emit('system_message', `準備搶答... ${count}`);
        
        const countdown = setInterval(() => {
            count--;
            if (count > 0) {
                io.emit('system_message', `準備搶答... ${count}`);
            } else {
                clearInterval(countdown);
                io.emit('system_message', `⚡ 🔔 請搶答！`);
                buzzerQueue = [];
                isBuzzerActive = true;
                io.emit('buzzer_activated');
            }
        }, 1000);
    });

    // 老師：開始【快速回答模式】倒數
    socket.on('teacher_start_fast_mode', () => {
        if (socket.id !== teacherSocketId) return;
        let count = 3;
        io.emit('system_message', `🎯 快速回答倒數... ${count}`);
        
        const countdown = setInterval(() => {
            count--;
            if (count > 0) {
                io.emit('system_message', `🎯 快速回答倒數... ${count}`);
            } else {
                clearInterval(countdown);
                io.emit('system_message', `⚡ 📣 全員請作答！越快選對分數越高！`);
                fastModeAnsweredPlayers.clear();
                isFastModeActive = true;
                fastModeStartTime = Date.now();
                io.emit('fast_mode_start'); 
            }
        }, 1000);
    });

    // 學生：按下搶答按鈕 (僅限搶答模式)
    socket.on('student_buzz', () => {
        if (currentMode !== 'buzzer' || !isBuzzerActive) return;
        if (!buzzerQueue.includes(socket.id)) {
            buzzerQueue.push(socket.id);
            const queueNames = buzzerQueue.map(id => players[id].name);
            io.emit('buzzer_queue_updated', queueNames);
            
            if (buzzerQueue.length === 1) {
                io.to(socket.id).emit('unlock_answer');
                io.emit('system_message', `${players[socket.id].name} 搶到了！請作答。`);
            }
        }
    });

    // 學生：送出答案
    socket.on('submit_answer', (answerIdx) => {
        if (!players[socket.id]) return;
        const currentQ = questions[currentQuestionIndex];

        if (currentMode === 'buzzer') {
            if (buzzerQueue[0] !== socket.id) return; 
            let isCorrect = (currentQ.type === 'multiple_choice' && answerIdx === currentQ.answer);

            if (isCorrect) {
                players[socket.id].score += 10;
                io.emit('system_message', `🎉 答對了！${players[socket.id].name} 加 10 分。`);
                io.emit('update_players', Object.values(players));
                isBuzzerActive = false; 
            } else {
                io.emit('system_message', `❌ 答錯了！${players[socket.id].name} 失去資格。`);
                buzzerQueue.shift(); 
                if (buzzerQueue.length > 0) {
                    const nextPlayerId = buzzerQueue[0];
                    io.to(nextPlayerId).emit('unlock_answer');
                    io.emit('system_message', `換第二順位 ${players[nextPlayerId].name} 作答！`);
                } else {
                    io.emit('system_message', `沒有人排隊了，老師請決定是否重新開放搶答。`);
                }
            }
        } else if (currentMode === 'fast') {
            if (!isFastModeActive) return;
            if (fastModeAnsweredPlayers.has(socket.id)) return; 

            fastModeAnsweredPlayers.add(socket.id);
            let isCorrect = (currentQ.type === 'multiple_choice' && answerIdx === currentQ.answer);

            if (isCorrect) {
                let timeElapsed = (Date.now() - fastModeStartTime) / 1000; 
                let speedBonus = Math.max(0, 10 - Math.floor(timeElapsed));
                let points = 10 + speedBonus;

                players[socket.id].score += points;
                socket.emit('system_message', `🎉 答對了！你獲得了 ${points} 分！（耗時 ${timeElapsed.toFixed(2)} 秒，加分：+${speedBonus}）`);
                io.emit('system_message', `📢 【快答卓越】${players[socket.id].name} 答對了！收下 ${points} 分。`);
            } else {
                socket.emit('system_message', `❌ 答錯囉！快速回答模式下答錯不加分。`);
            }
            io.emit('update_players', Object.values(players));
        }
    });

    // 老師：下一題
    socket.on('teacher_next_question', () => {
        if (socket.id !== teacherSocketId) return; 
        currentQuestionIndex++;
        if (currentQuestionIndex < questions.length) {
            isBuzzerActive = false;
            isFastModeActive = false;
            buzzerQueue = [];
            fastModeAnsweredPlayers.clear();
            
            emitNewQuestion();
            io.emit('system_message', `第 ${currentQuestionIndex + 1} 題準備！目前模式為：${currentMode === 'buzzer' ? '搶答模式' : '快速回答'}`);
        }
    });

    // 老師：跳題
    socket.on('teacher_jump_question', (index) => {
        if (socket.id !== teacherSocketId) return; 
        if (index >= 0 && index < questions.length) {
            currentQuestionIndex = index;
            isBuzzerActive = false;
            isFastModeActive = false;
            buzzerQueue = [];
            fastModeAnsweredPlayers.clear();
            
            emitNewQuestion();
            io.emit('system_message', `🚀 老師已跳轉至：第 ${currentQuestionIndex + 1} 題！`);
        }
    });

    // 老師：公布答案
    socket.on('teacher_reveal_answer', () => {
        if (socket.id !== teacherSocketId) return;
        isBuzzerActive = false;
        isFastModeActive = false;
        
        const currentQ = questions[currentQuestionIndex];
        if (currentQ && currentQ.type === 'multiple_choice') {
            const correctIdx = currentQ.answer;
            const optionText = currentQ.options[correctIdx];
            
            io.emit('reveal_answer', { answerIndex: correctIdx, optionText });
            io.emit('system_message', `💡 【老師公布答案】本題正確答案為：${optionText}`);
        }
    });

    // 老師：上傳自訂題庫 (.json)
    socket.on('teacher_upload_questions', (data) => {
        if (socket.id !== teacherSocketId) return;
        const { newQuestions, resetScores } = data || {};

        if (!Array.isArray(newQuestions) || newQuestions.length === 0) {
            socket.emit('system_message', '❌ 題庫上傳失敗：JSON 必須是非空的題目陣列！');
            return;
        }

        // 驗證每一題的基本結構
        const isValid = newQuestions.every(q => 
            typeof q.question === 'string' && 
            Array.isArray(q.options) && 
            q.options.length > 0 && 
            typeof q.answer === 'number'
        );

        if (!isValid) {
            socket.emit('system_message', '❌ 題庫上傳失敗：部分題目缺少 question、options 或 answer 欄位！');
            return;
        }

        // 自動補齊 type 與 id
        questions = newQuestions.map((q, idx) => ({
            id: q.id || idx + 1,
            type: q.type || 'multiple_choice',
            question: q.question,
            options: q.options,
            answer: q.answer
        }));

        currentQuestionIndex = 0;
        isBuzzerActive = false;
        isFastModeActive = false;
        buzzerQueue = [];
        fastModeAnsweredPlayers.clear();

        if (resetScores) {
            Object.values(players).forEach(p => p.score = 0);
            io.emit('update_players', Object.values(players));
        }

        io.emit('buzzer_queue_updated', []);
        emitNewQuestion();
        io.emit('system_message', `📂 老師已載入新題庫（共 ${questions.length} 題），從第 1 題開始！${resetScores ? '（全班積分已歸零）' : ''}`);
    });

    // 老師：還原預設題庫與重置分數
    socket.on('teacher_reset_default_questions', (data) => {
        if (socket.id !== teacherSocketId) return;
        const { resetScores } = data || {};

        questions = JSON.parse(JSON.stringify(defaultQuestions));
        currentQuestionIndex = 0;
        isBuzzerActive = false;
        isFastModeActive = false;
        buzzerQueue = [];
        fastModeAnsweredPlayers.clear();

        if (resetScores) {
            Object.values(players).forEach(p => p.score = 0);
            io.emit('update_players', Object.values(players));
        }

        io.emit('buzzer_queue_updated', []);
        emitNewQuestion();
        io.emit('system_message', `🔄 老師已還原系統預設題庫（共 ${questions.length} 題），從第 1 題開始！${resetScores ? '（全班積分已歸零）' : ''}`);
    });

    // 老師：隨機打亂題目與選項順序
    socket.on('teacher_shuffle_questions', (data) => {
        if (socket.id !== teacherSocketId) return;
        const { resetScores } = data || {};

        // Fisher-Yates 洗牌演算法
        function shuffleArray(arr) {
            const copy = [...arr];
            for (let i = copy.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [copy[i], copy[j]] = [copy[j], copy[i]];
            }
            return copy;
        }

        const labels = ['(A)', '(B)', '(C)', '(D)', '(E)', '(F)'];

        // 1. 先打亂題目陣列順序
        const shuffledQuestions = shuffleArray(questions);

        // 2. 更新每題題號，並打亂該題的選項與重設正確答案索引
        questions = shuffledQuestions.map((q, idx) => {
            // 移除原本題目開頭的題號 (例如 "15. ")，重新加上新題號
            const cleanQuestionText = q.question.replace(/^\d+[\.\、\s]+/, '');
            const newQuestionText = `${idx + 1}. ${cleanQuestionText}`;

            if (q.type === 'multiple_choice' && Array.isArray(q.options)) {
                // 將每個選項綁定是否為正確答案，並去除原本開頭的 (A) (B) (C) (D) 標籤
                const optionItems = q.options.map((optText, optIdx) => {
                    const cleanOpt = String(optText).replace(/^[\(\（][A-Za-z][\)\）]\s*/, '');
                    return {
                        cleanText: cleanOpt,
                        isCorrect: optIdx === q.answer
                    };
                });

                // 打亂選項順序
                const shuffledOptions = shuffleArray(optionItems);

                // 重新加上 (A) (B) (C) (D) 標籤並找出新的正確答案索引
                let newAnswerIdx = 0;
                const finalOptions = shuffledOptions.map((item, newOptIdx) => {
                    if (item.isCorrect) newAnswerIdx = newOptIdx;
                    const prefix = labels[newOptIdx] || `(${newOptIdx + 1})`;
                    return `${prefix} ${item.cleanText}`;
                });

                return {
                    ...q,
                    id: idx + 1,
                    question: newQuestionText,
                    options: finalOptions,
                    answer: newAnswerIdx
                };
            }

            return {
                ...q,
                id: idx + 1,
                question: newQuestionText
            };
        });

        currentQuestionIndex = 0;
        isBuzzerActive = false;
        isFastModeActive = false;
        buzzerQueue = [];
        fastModeAnsweredPlayers.clear();

        if (resetScores) {
            Object.values(players).forEach(p => p.score = 0);
            io.emit('update_players', Object.values(players));
        }

        io.emit('buzzer_queue_updated', []);
        emitNewQuestion();
        io.emit('system_message', `🔀 老師已隨機打亂所有題目與選項順序！重新從第 1 題開始！${resetScores ? '（全班積分已歸零）' : ''}`);
    });

    // 老師：完成作答 (觸發頒獎典禮與全班排名)
    socket.on('teacher_finish_quiz', () => {
        if (socket.id !== teacherSocketId) return; 
        
        // 結算所有學生成績並由高到低排序
        const students = Object.values(players)
            .filter(p => p.role === 'student')
            .sort((a, b) => b.score - a.score);
        
        // 直接將所有學生名單傳給前端，前端自己切前三名跟全班
        io.emit('show_final_results', students);
    });

    socket.on('disconnect', () => {
        if (socket.id === teacherSocketId) {
            hasTeacher = false;
            teacherSocketId = null;
            io.emit('teacher_status_update', { hasTeacher: false });
            io.emit('system_message', `⚠️ 教師已離線，開放重新建立大廳。`);
        }

        delete players[socket.id];
        io.emit('update_players', Object.values(players));
        buzzerQueue = buzzerQueue.filter(id => id !== socket.id);
        fastModeAnsweredPlayers.delete(socket.id);
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`伺服器運行於 http://localhost:${PORT}`);
});
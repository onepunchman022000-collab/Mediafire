(function () {
  const STORAGE_KEY = 'mf_store_chat_history_v1';
  const LANG_STORAGE_KEY = 'mf_store_chat_lang_v1';
  const CALLOUT_DISMISS_KEY = 'mf_store_chat_callout_dismissed_v1';
  const MAX_STORED_MESSAGES = 60;
  const MAX_SEND_MESSAGES = 20;
  const MAX_INPUT_CHARS = 8000;

  if (document.getElementById('ai-chat-root')) return;

  const contextModId = String(document.body.getAttribute('data-context-mod-id') || '').trim();
  const contextModTitle = String(document.body.getAttribute('data-context-mod-title') || '').trim();

  const LANGUAGES = [
    {
      code: 'auto',
      short: 'All Lang',
      name: 'Auto (All Languages)',
      native: 'Auto / All Languages',
      launcher: 'AI Assistant',
      title: 'Store Assistant',
      subStore: 'Store Q&A & Download Help',
      subModPrefix: 'Ask about',
      clear: 'Clear',
      expand: 'Expand',
      compact: 'Compact',
      copy: 'Copy',
      copied: 'Copied',
      retry: 'Retry',
      placeholder: 'Ask in any language (Khmer, English...)...',
      welcomeTitle: 'Hi! How can I help you?',
      calloutHi: 'Hi! How can I help you?',
      calloutSub: "I'm Ai Assistant DarkRed Mediafire Store",
      authorLabel: 'Ai Assistant · DarkRed Mediafire Store',
      replyingFromPrefix: 'Replying from',
      welcomeStore: 'Ask about Mods, APKs, XAPKs, ZIPs, LUA scripts, file sizes, or installation help in any language.',
      welcomeMod: 'Ask anything about "{mod}", file size, download steps, or other Store releases in any language.',
      langMenuTitle: 'Change All Language',
      langSearchPlaceholder: 'Search language...',
      clearedToast: 'Chat cleared.',
      suggestionsStore: [
        'What are the latest mods & APKs?',
        'តើត្រូវដំឡើង APK និង XAPK ដូចម្តេច?',
        'Which release has the most downloads?',
        'APK will not install, how do I fix it?',
      ],
      suggestionsMod: [
        'Tell me about {mod}',
        'តើត្រូវដំឡើងឯកសារនេះដូចម្តេច?',
        'What is the file size & version?',
        'Show latest releases in the Store',
      ],
    },
    {
      code: 'km',
      short: 'ខ្មែរ',
      name: 'Khmer',
      native: 'ភាសាខ្មែរ (Khmer)',
      launcher: 'ជំនួយការ AI',
      title: 'ជំនួយការ Store',
      subStore: 'សួរព័ត៌មាន & ជំនួយការទាញយក',
      subModPrefix: 'សួរអំពី',
      clear: 'សម្អាត',
      expand: 'ពង្រីក',
      compact: 'បង្រួម',
      copy: 'ចម្លង',
      copied: 'បានចម្លង',
      retry: 'សាកល្បងម្ដងទៀត',
      placeholder: 'សួរជាភាសាខ្មែរ...',
      welcomeTitle: 'សួស្តី! តើខ្ញុំអាចជួយអ្វីបានខ្លះ?',
      calloutHi: 'Hi! How can I help you?',
      calloutSub: "I'm Ai Assistant DarkRed Mediafire Store",
      authorLabel: 'Ai Assistant · DarkRed Mediafire Store',
      replyingFromPrefix: 'កំពុងឆ្លើយតបពី',
      welcomeStore: 'សួរអំពី Mods, APK, XAPK, ZIP, ស្គ្រីប LUA, ទំហំឯកសារ ឬរបៀបដំឡើង។',
      welcomeMod: 'សួរអ្វីក៏បានអំពី "{mod}", ទំហំឯកសារ, របៀបទាញយក ឬកម្មវិធីផ្សេងៗក្នុង Store។',
      langMenuTitle: 'ប្តូរភាសាទាំងអស់ (Change All Language)',
      langSearchPlaceholder: 'ស្វែងរកភាសា...',
      clearedToast: 'បានសម្អាតការសន្ទនា។',
      suggestionsStore: [
        'តើមាន Mods និង APK ថ្មីៗអ្វីខ្លះ?',
        'តើត្រូវដំឡើង APK និង XAPK ដូចម្តេច?',
        'តើកម្មវិធីណាមានអ្នកទាញយកច្រើនជាងគេ?',
        'ដំឡើង APK មិនបាន តើត្រូវដោះស្រាយយ៉ាងណា?',
      ],
      suggestionsMod: [
        'ប្រាប់ខ្ញុំអំពី {mod}',
        'តើត្រូវដំឡើងឯកសារនេះដូចម្តេច?',
        'តើទំហំឯកសារ និងកំណែប៉ុន្មាន?',
        'បង្ហាញកម្មវិធីថ្មីៗក្នុង Store',
      ],
    },
    {
      code: 'en',
      short: 'EN',
      name: 'English',
      native: 'English',
      launcher: 'AI Assistant',
      title: 'Store Assistant',
      subStore: 'Store Q&A & Download Help',
      subModPrefix: 'Ask about',
      clear: 'Clear',
      expand: 'Expand',
      compact: 'Compact',
      copy: 'Copy',
      copied: 'Copied',
      retry: 'Retry',
      placeholder: 'Ask a question in English...',
      welcomeTitle: 'Hi! How can I help you?',
      calloutHi: 'Hi! How can I help you?',
      calloutSub: "I'm Ai Assistant DarkRed Mediafire Store",
      authorLabel: 'Ai Assistant · DarkRed Mediafire Store',
      welcomeStore: 'Ask about Mods, APKs, XAPKs, ZIPs, LUA scripts, file sizes, or installation help.',
      welcomeMod: 'Ask anything about "{mod}", file size, download steps, or other Store releases.',
      langMenuTitle: 'Change All Language',
      langSearchPlaceholder: 'Search language...',
      clearedToast: 'Chat cleared.',
      suggestionsStore: [
        'What are the latest mods & APKs?',
        'How do I install APK and XAPK files?',
        'Which release has the most downloads?',
        'APK will not install, how do I fix it?',
      ],
      suggestionsMod: [
        'Tell me about {mod}',
        'How do I install this file?',
        'What is the file size & version?',
        'Show latest releases in the Store',
      ],
    },
    {
      code: 'th',
      short: 'ไทย',
      name: 'Thai',
      native: 'ภาษาไทย (Thai)',
      launcher: 'ผู้ช่วย AI',
      title: 'ผู้ช่วยร้านค้า',
      subStore: 'ถาม-ตอบ และวิธีดาวน์โหลด',
      subModPrefix: 'ถามเกี่ยวกับ',
      clear: 'ล้าง',
      expand: 'ขยาย',
      compact: 'ย่อ',
      copy: 'คัดลอก',
      copied: 'คัดลอกแล้ว',
      retry: 'ลองใหม่',
      placeholder: 'พิมพ์คำถามเป็นภาษาไทย...',
      welcomeTitle: 'สวัสดี! ให้ฉันช่วยอะไรได้บ้าง?',
      welcomeStore: 'สอบถามเกี่ยวกับ Mods, APK, XAPK, ZIP, สคริปต์ LUA ขนาดไฟล์ หรือวิธีติดตั้งได้เลย',
      welcomeMod: 'สอบถามเกี่ยวกับ "{mod}" ขนาดไฟล์ ขั้นตอนการดาวน์โหลด หรือไฟล์อื่นในร้านค้า',
      langMenuTitle: 'เปลี่ยนภาษาทั้งหมด (Change All Language)',
      langSearchPlaceholder: 'ค้นหาภาษา...',
      clearedToast: 'ล้างแชทแล้ว',
      suggestionsStore: [
        'มี Mods และ APK ล่าสุดอะไรบ้าง?',
        'วิธีติดตั้งไฟล์ APK และ XAPK ทำอย่างไร?',
        'ไฟล์ไหนมียอดดาวน์โหลดสูงสุด?',
        'ติดตั้ง APK ไม่ได้ ต้องแก้ไขอย่างไร?',
      ],
      suggestionsMod: [
        'บอกรายละเอียดเกี่ยวกับ {mod}',
        'ไฟล์นี้ติดตั้งอย่างไร?',
        'ขนาดไฟล์และเวอร์ชันเท่าไร?',
        'แสดงไฟล์ล่าสุดในร้านค้า',
      ],
    },
    {
      code: 'vi',
      short: 'VI',
      name: 'Vietnamese',
      native: 'Tiếng Việt (Vietnamese)',
      launcher: 'Trợ lý AI',
      title: 'Trợ lý Cửa hàng',
      subStore: 'Hỏi đáp & Hỗ trợ tải xuống',
      subModPrefix: 'Hỏi về',
      clear: 'Xóa',
      expand: 'Mở rộng',
      compact: 'Thu gọn',
      copy: 'Sao chép',
      copied: 'Đã chép',
      retry: 'Thử lại',
      placeholder: 'Đặt câu hỏi bằng Tiếng Việt...',
      welcomeTitle: 'Xin chào! Tôi có thể giúp gì cho bạn?',
      welcomeStore: 'Hỏi về Mods, APK, XAPK, ZIP, script LUA, dung lượng tệp hoặc cách cài đặt.',
      welcomeMod: 'Hỏi bất cứ điều gì về "{mod}", dung lượng tệp, cách tải hoặc bản phát hành khác.',
      langMenuTitle: 'Đổi tất cả ngôn ngữ (Change All Language)',
      langSearchPlaceholder: 'Tìm ngôn ngữ...',
      clearedToast: 'Đã xóa cuộc trò chuyện.',
      suggestionsStore: [
        'Có những Mods & APK mới nhất nào?',
        'Cách cài đặt tệp APK và XAPK?',
        'Bản phát hành nào có nhiều lượt tải nhất?',
        'Không cài được APK thì sửa thế nào?',
      ],
      suggestionsMod: [
        'Cho tôi biết về {mod}',
        'Cách cài đặt tệp này?',
        'Dung lượng và phiên bản là bao nhiêu?',
        'Hiển thị các bản phát hành mới nhất',
      ],
    },
    {
      code: 'zh',
      short: '中文',
      name: 'Chinese',
      native: '中文 (Chinese)',
      launcher: 'AI 助手',
      title: '商店助手',
      subStore: '商店问答与下载帮助',
      subModPrefix: '询问关于',
      clear: '清空',
      expand: '展开',
      compact: '收起',
      copy: '复制',
      copied: '已复制',
      retry: '重试',
      placeholder: '请用中文提问...',
      welcomeTitle: '你好！有什么可以帮你的吗？',
      welcomeStore: '可询问 Mods、APK、XAPK、ZIP、LUA 脚本、文件大小或安装方法。',
      welcomeMod: '可询问关于 "{mod}" 的详情、文件大小、下载步骤或其他资源。',
      langMenuTitle: '切换全部语言 (Change All Language)',
      langSearchPlaceholder: '搜索语言...',
      clearedToast: '对话已清空。',
      suggestionsStore: [
        '最新有哪些 Mods 和 APK？',
        '如何安装 APK 和 XAPK 文件？',
        '哪个资源下载次数最多？',
        'APK 安装失败怎么办？',
      ],
      suggestionsMod: [
        '介绍一下 {mod}',
        '如何安装这个文件？',
        '文件大小和版本是多少？',
        '显示最新发布的资源',
      ],
    },
    {
      code: 'ja',
      short: '日本語',
      name: 'Japanese',
      native: '日本語 (Japanese)',
      launcher: 'AIアシスタント',
      title: 'ストアアシスタント',
      subStore: '質問とダウンロード案内',
      subModPrefix: '質問対象:',
      clear: 'クリア',
      expand: '拡大',
      compact: '縮小',
      copy: 'コピー',
      copied: 'コピー済み',
      retry: '再試行',
      placeholder: '日本語で質問してください...',
      welcomeTitle: 'こんにちは！どのようなご用件ですか？',
      welcomeStore: 'Mods、APK、XAPK、ZIP、LUAスクリプト、ファイルサイズやインストール手順について質問できます。',
      welcomeMod: '「{mod}」のサイズ、インストール手順、その他のリリースについて質問できます。',
      langMenuTitle: '言語をすべて変更 (Change All Language)',
      langSearchPlaceholder: '言語を検索...',
      clearedToast: 'チャットを消去しました。',
      suggestionsStore: [
        '最新の Mods や APK は何ですか？',
        'APK と XAPK のインストール方法は？',
        '一番ダウンロードされているファイルは？',
        'APK がインストールできない場合の対処法は？',
      ],
      suggestionsMod: [
        '{mod} について教えて',
        'このファイルのインストール方法は？',
        'ファイルサイズとバージョンは？',
        '最新のリリースを表示して',
      ],
    },
    {
      code: 'ko',
      short: '한국어',
      name: 'Korean',
      native: '한국어 (Korean)',
      launcher: 'AI 도우미',
      title: '스토어 도우미',
      subStore: '스토어 Q&A 및 다운로드 도움말',
      subModPrefix: '문의:',
      clear: '지우기',
      expand: '확장',
      compact: '축소',
      copy: '복사',
      copied: '복사됨',
      retry: '다시 시도',
      placeholder: '한국어로 질문하세요...',
      welcomeTitle: '안녕하세요! 무엇을 도와드릴까요?',
      welcomeStore: 'Mods, APK, XAPK, ZIP, LUA 스크립트, 파일 크기 또는 설치 방법을 물어보세요.',
      welcomeMod: '"{mod}"의 파일 크기, 다운로드 방법 또는 다른 릴리스에 대해 물어보세요.',
      langMenuTitle: '전체 언어 변경 (Change All Language)',
      langSearchPlaceholder: '언어 검색...',
      clearedToast: '대화가 삭제되었습니다.',
      suggestionsStore: [
        '최신 Mods 및 APK는 무엇인가요?',
        'APK 및 XAPK 파일은 어떻게 설치하나요?',
        '다운로드 수가 가장 많은 파일은?',
        'APK 설치가 안 될 때 해결 방법은?',
      ],
      suggestionsMod: [
        '{mod}에 대해 알려주세요',
        '이 파일은 어떻게 설치하나요?',
        '파일 크기와 버전이 어떻게 되나요?',
        '최신 릴리스 보기',
      ],
    },
    {
      code: 'id',
      short: 'ID',
      name: 'Indonesian',
      native: 'Bahasa Indonesia',
      launcher: 'Asisten AI',
      title: 'Asisten Toko',
      subStore: 'Tanya Jawab & Bantuan Unduh',
      subModPrefix: 'Tanya tentang',
      clear: 'Hapus',
      expand: 'Perluas',
      compact: 'Ringkas',
      copy: 'Salin',
      copied: 'Disalin',
      retry: 'Coba lagi',
      placeholder: 'Tanya dalam Bahasa Indonesia...',
      welcomeTitle: 'Halo! Ada yang bisa dibantu?',
      welcomeStore: 'Tanyakan tentang Mods, APK, XAPK, ZIP, skrip LUA, ukuran file, atau cara instalasi.',
      welcomeMod: 'Tanyakan apa saja tentang "{mod}", ukuran file, cara unduh, atau rilis lainnya.',
      langMenuTitle: 'Ubah Semua Bahasa (Change All Language)',
      langSearchPlaceholder: 'Cari bahasa...',
      clearedToast: 'Obrolan dibersihkan.',
      suggestionsStore: [
        'Apa Mods & APK terbaru?',
        'Bagaimana cara pasang file APK dan XAPK?',
        'Rilis mana yang paling banyak diunduh?',
        'APK gagal terpasang, bagaimana solusinya?',
      ],
      suggestionsMod: [
        'Jelaskan tentang {mod}',
        'Bagaimana cara pasang file ini?',
        'Berapa ukuran file dan versinya?',
        'Tampilkan rilis terbaru di Toko',
      ],
    },
    {
      code: 'ms',
      short: 'MS',
      name: 'Malay',
      native: 'Bahasa Melayu',
      launcher: 'Pembantu AI',
      title: 'Pembantu Kedai',
      subStore: 'Soal Jawab & Bantuan Muat Turun',
      subModPrefix: 'Tanya mengenai',
      clear: 'Padam',
      expand: 'Besarkan',
      compact: 'Kecilkan',
      copy: 'Salin',
      copied: 'Disalin',
      retry: 'Cuba lagi',
      placeholder: 'Tanya dalam Bahasa Melayu...',
      welcomeTitle: 'Hai! Bagaimana saya boleh bantu?',
      welcomeStore: 'Tanya tentang Mods, APK, XAPK, ZIP, skrip LUA, saiz fail atau panduan pemasangan.',
      welcomeMod: 'Tanya apa sahaja tentang "{mod}", saiz fail, langkah muat turun atau fail lain.',
      langMenuTitle: 'Tukar Semua Bahasa (Change All Language)',
      langSearchPlaceholder: 'Cari bahasa...',
      clearedToast: 'Perbualan dipadam.',
      suggestionsStore: [
        'Apakah Mods & APK terkini?',
        'Bagaimana cara memasang fail APK dan XAPK?',
        'Fail manakah paling banyak dimuat turun?',
        'APK gagal dipasang, apakah penyelesaiannya?',
      ],
      suggestionsMod: [
        'Beritahu saya tentang {mod}',
        'Bagaimana cara memasang fail ini?',
        'Apakah saiz fail dan versinya?',
        'Tunjukkan keluaran terkini',
      ],
    },
    {
      code: 'fr',
      short: 'FR',
      name: 'French',
      native: 'Français (French)',
      launcher: 'Assistant IA',
      title: 'Assistant Boutique',
      subStore: 'Questions & Aide au téléchargement',
      subModPrefix: 'À propos de',
      clear: 'Effacer',
      expand: 'Agrandir',
      compact: 'Réduire',
      copy: 'Copier',
      copied: 'Copié',
      retry: 'Réessayer',
      placeholder: 'Posez votre question en français...',
      welcomeTitle: 'Bonjour ! Comment puis-je vous aider ?',
      welcomeStore: 'Posez vos questions sur les Mods, APK, XAPK, ZIP, scripts LUA, tailles ou installation.',
      welcomeMod: 'Posez vos questions sur "{mod}", sa taille, son installation ou les autres fichiers.',
      langMenuTitle: 'Changer toutes les langues',
      langSearchPlaceholder: 'Rechercher une langue...',
      clearedToast: 'Discussion effacée.',
      suggestionsStore: [
        'Quels sont les derniers Mods et APK ?',
        'Comment installer les fichiers APK et XAPK ?',
        'Quel fichier a le plus de téléchargements ?',
        'APK ne s’installe pas, comment réparer ?',
      ],
      suggestionsMod: [
        'Parle-moi de {mod}',
        'Comment installer ce fichier ?',
        'Quelle est la taille et la version ?',
        'Voir les dernières sorties',
      ],
    },
    {
      code: 'es',
      short: 'ES',
      name: 'Spanish',
      native: 'Español (Spanish)',
      launcher: 'Asistente IA',
      title: 'Asistente de Tienda',
      subStore: 'Preguntas y ayuda de descarga',
      subModPrefix: 'Preguntar sobre',
      clear: 'Limpiar',
      expand: 'Ampliar',
      compact: 'Compacto',
      copy: 'Copiar',
      copied: 'Copiado',
      retry: 'Reintentar',
      placeholder: 'Escribe tu pregunta en español...',
      welcomeTitle: '¡Hola! ¿Cómo puedo ayudarte?',
      welcomeStore: 'Pregunta sobre Mods, APK, XAPK, ZIP, scripts LUA, tamaños o cómo instalar.',
      welcomeMod: 'Pregunta lo que quieras sobre "{mod}", tamaño, pasos de descarga u otros archivos.',
      langMenuTitle: 'Cambiar todo el idioma',
      langSearchPlaceholder: 'Buscar idioma...',
      clearedToast: 'Chat borrado.',
      suggestionsStore: [
        '¿Cuáles son los últimos Mods y APK?',
        '¿Cómo instalo archivos APK y XAPK?',
        '¿Qué archivo tiene más descargas?',
        'No se instala el APK, ¿cómo solucionarlo?',
      ],
      suggestionsMod: [
        'Cuéntame sobre {mod}',
        '¿Cómo instalo este archivo?',
        '¿Cuál es el tamaño y la versión?',
        'Mostrar últimos lanzamientos',
      ],
    },
    {
      code: 'de',
      short: 'DE',
      name: 'German',
      native: 'Deutsch (German)',
      launcher: 'KI-Assistent',
      title: 'Store-Assistent',
      subStore: 'Fragen & Download-Hilfe',
      subModPrefix: 'Frage zu',
      clear: 'Leeren',
      expand: 'Erweitern',
      compact: 'Kompakt',
      copy: 'Kopieren',
      copied: 'Kopiert',
      retry: 'Erneut',
      placeholder: 'Frage auf Deutsch stellen...',
      welcomeTitle: 'Hallo! Wie kann ich helfen?',
      welcomeStore: 'Frage nach Mods, APKs, XAPKs, ZIPs, LUA-Skripten, Dateigrößen oder Installationshilfe.',
      welcomeMod: 'Frage alles zu "{mod}", Dateigröße, Download-Schritten oder anderen Releases.',
      langMenuTitle: 'Alle Sprachen ändern',
      langSearchPlaceholder: 'Sprache suchen...',
      clearedToast: 'Chat geleert.',
      suggestionsStore: [
        'Was sind die neuesten Mods & APKs?',
        'Wie installiere ich APK- und XAPK-Dateien?',
        'Welcher Release hat die meisten Downloads?',
        'APK lässt sich nicht installieren – was tun?',
      ],
      suggestionsMod: [
        'Erzähl mir mehr über {mod}',
        'Wie installiere ich diese Datei?',
        'Wie groß ist die Datei und welche Version?',
        'Neueste Releases im Store zeigen',
      ],
    },
    {
      code: 'ru',
      short: 'RU',
      name: 'Russian',
      native: 'Русский (Russian)',
      launcher: 'ИИ-помощник',
      title: 'Помощник магазина',
      subStore: 'Вопросы и помощь с загрузкой',
      subModPrefix: 'Спросить о',
      clear: 'Очистить',
      expand: 'Развернуть',
      compact: 'Свернуть',
      copy: 'Копировать',
      copied: 'Скопировано',
      retry: 'Повторить',
      placeholder: 'Задайте вопрос на русском...',
      welcomeTitle: 'Привет! Чем могу помочь?',
      welcomeStore: 'Спрашивайте о Mods, APK, XAPK, ZIP, LUA-скриптах, размере файлов или установке.',
      welcomeMod: 'Спросите о "{mod}", размере файла, установке или других релизах.',
      langMenuTitle: 'Сменить язык (Change All Language)',
      langSearchPlaceholder: 'Поиск языка...',
      clearedToast: 'Чат очищен.',
      suggestionsStore: [
        'Какие новые Mods и APK появились?',
        'Как установить файлы APK и XAPK?',
        'Какой файл скачивают чаще всего?',
        'APK не устанавливается, что делать?',
      ],
      suggestionsMod: [
        'Расскажи о {mod}',
        'Как установить этот файл?',
        'Какой размер файла и версия?',
        'Показать последние релизы',
      ],
    },
    {
      code: 'ar',
      short: 'AR',
      name: 'Arabic',
      native: 'العربية (Arabic)',
      launcher: 'مساعد الذكاء',
      title: 'مساعد المتجر',
      subStore: 'الأسئلة ومساعدة التحميل',
      subModPrefix: 'اسأل عن',
      clear: 'مسح',
      expand: 'توسيع',
      compact: 'تصغير',
      copy: 'نسخ',
      copied: 'تم النسخ',
      retry: 'إعادة',
      placeholder: 'اسأل باللغة العربية...',
      welcomeTitle: 'مرحباً! كيف يمكنني مساعدتك؟',
      welcomeStore: 'اسأل عن Mods وAPK وXAPK وZIP وملفات LUA أو خطوات التثبيت.',
      welcomeMod: 'اسأل عن "{mod}" وحجم الملف وخطوات التحميل أو الإصدارات الأخرى.',
      langMenuTitle: 'تغيير كل اللغات (Change All Language)',
      langSearchPlaceholder: 'ابحث عن لغة...',
      clearedToast: 'تم مسح المحادثة.',
      suggestionsStore: [
        'ما هي أحدث ملفات Mods و APK؟',
        'كيف أقوم بتثبيت ملفات APK و XAPK؟',
        'ما هو الملف الأكثر تحميلاً؟',
        'فشل تثبيت APK، ما الحل؟',
      ],
      suggestionsMod: [
        'أخبرني عن {mod}',
        'كيف أثبت هذا الملف؟',
        'ما هو حجم الملف والإصدار؟',
        'اعرض أحدث الملفات في المتجر',
      ],
    },
    {
      code: 'hi',
      short: 'HI',
      name: 'Hindi',
      native: 'हिन्दी (Hindi)',
      launcher: 'AI सहायक',
      title: 'स्टोर सहायक',
      subStore: 'प्रश्न और डाउनलोड सहायता',
      subModPrefix: 'पूछें:',
      clear: 'साफ़ करें',
      expand: 'बड़ा करें',
      compact: 'छोटा करें',
      copy: 'कॉपी',
      copied: 'कॉपी हुआ',
      retry: 'पुनः प्रयास',
      placeholder: 'हिंदी में अपना प्रश्न पूछें...',
      welcomeTitle: 'नमस्ते! मैं आपकी क्या मदद कर सकता हूँ?',
      welcomeStore: 'Mods, APK, XAPK, ZIP, LUA स्क्रिप्ट, फ़ाइल आकार या इंस्टॉल करने के बारे में पूछें।',
      welcomeMod: '"{mod}" के बारे में, फ़ाइल आकार, डाउनलोड या अन्य रिलीज़ के बारे में पूछें।',
      langMenuTitle: 'सभी भाषा बदलें (Change All Language)',
      langSearchPlaceholder: 'भाषा खोजें...',
      clearedToast: 'चैट साफ़ हो गई।',
      suggestionsStore: [
        'नवीनतम Mods और APK कौन से हैं?',
        'APK और XAPK फ़ाइल कैसे इंस्टॉल करें?',
        'सबसे अधिक डाउनलोड कौन सी रिलीज़ में हैं?',
        'APK इंस्टॉल नहीं हो रहा, कैसे ठीक करें?',
      ],
      suggestionsMod: [
        '{mod} के बारे में बताएं',
        'इस फ़ाइल को कैसे इंस्टॉल करें?',
        'फ़ाइल का आकार और वर्ज़न क्या है?',
        'स्टोर में नवीनतम रिलीज़ दिखाएं',
      ],
    },
    {
      code: 'pt',
      short: 'PT',
      name: 'Portuguese',
      native: 'Português (Portuguese)',
      launcher: 'Assistente IA',
      title: 'Assistente da Loja',
      subStore: 'Dúvidas e ajuda de download',
      subModPrefix: 'Perguntar sobre',
      clear: 'Limpar',
      expand: 'Expandir',
      compact: 'Compacto',
      copy: 'Copiar',
      copied: 'Copiado',
      retry: 'Tentar',
      placeholder: 'Pergunte em português...',
      welcomeTitle: 'Olá! Como posso ajudar?',
      welcomeStore: 'Pergunte sobre Mods, APKs, XAPKs, ZIPs, scripts LUA, tamanhos ou instalação.',
      welcomeMod: 'Pergunte sobre "{mod}", tamanho do arquivo, passos de download ou outros arquivos.',
      langMenuTitle: 'Alterar todo o idioma',
      langSearchPlaceholder: 'Buscar idioma...',
      clearedToast: 'Conversa limpa.',
      suggestionsStore: [
        'Quais são os últimos Mods e APKs?',
        'Como instalar arquivos APK e XAPK?',
        'Qual arquivo tem mais downloads?',
        'APK não instala, como resolver?',
      ],
      suggestionsMod: [
        'Fale sobre {mod}',
        'Como instalar este arquivo?',
        'Qual é o tamanho e a versão?',
        'Mostrar lançamentos recentes',
      ],
    },
  ];

  const LANG_MAP = new Map(LANGUAGES.map((l) => [l.code, l]));

  function loadLanguage() {
    try {
      const saved = String(window.localStorage.getItem(LANG_STORAGE_KEY) || 'auto').trim().toLowerCase();
      return LANG_MAP.has(saved) ? saved : 'auto';
    } catch {
      return 'auto';
    }
  }

  function saveLanguage(code) {
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, code);
    } catch {
      // Ignore storage errors
    }
  }

  function getLangPack(code) {
    return LANG_MAP.get(code) || LANGUAGES[0];
  }

  let currentLang = loadLanguage();
  let messages = loadHistory();
  let isOpen = false;
  let isSending = false;
  let isExpanded = false;
  let isLangMenuOpen = false;
  let lastFailedText = '';
  let loadingStartedAt = 0;
  let loadingTimerId = 0;
  let loadingTimerEl = null;
  let isCalloutDismissed = false;
  try {
    isCalloutDismissed = window.sessionStorage.getItem(CALLOUT_DISMISS_KEY) === '1';
  } catch {
    isCalloutDismissed = false;
  }
  let assistantStatus = {
    loaded: false,
    configured: true,
    activeModel: '',
    activeModelOnline: true,
    activeModelLatencyMs: 0,
    activeModelVerified: false,
  };

  function stopLoadingTimer() {
    if (loadingTimerId) {
      window.clearInterval(loadingTimerId);
      loadingTimerId = 0;
    }
    loadingTimerEl = null;
  }

  function startLoadingTimer(targetEl) {
    stopLoadingTimer();
    loadingTimerEl = targetEl || null;
    if (!loadingStartedAt) loadingStartedAt = Date.now();
    const update = () => {
      if (!loadingTimerEl) return;
      const elapsedSec = Math.max(0, (Date.now() - loadingStartedAt) / 1000);
      loadingTimerEl.textContent = elapsedSec.toFixed(1) + 's';
    };
    update();
    loadingTimerId = window.setInterval(update, 100);
  }

  function loadHistory() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-MAX_STORED_MESSAGES)
        .map((m) => ({
          role: m.role,
          content: m.content.slice(0, 24000),
          model: typeof m.model === 'string' ? m.model.slice(0, 120) : '',
          latencyMs: Number(m.latencyMs) > 0 ? Math.round(Number(m.latencyMs)) : 0,
          createdAt: typeof m.createdAt === 'string' ? m.createdAt : new Date().toISOString(),
        }));
    } catch {
      return [];
    }
  }

  function saveHistory() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-MAX_STORED_MESSAGES)));
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }

  function showLocalToast(text) {
    const existingToast = document.getElementById('toast');
    if (existingToast) {
      existingToast.textContent = text;
      existingToast.classList.add('is-visible');
      window.clearTimeout(existingToast._chatTimer);
      existingToast._chatTimer = window.setTimeout(() => {
        existingToast.classList.remove('is-visible');
      }, 2200);
    }
  }

  function createSvgIcon(paths, size) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const el = document.createElementNS(svgNS, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function isSafeChatLink(href) {
    if (!href) return false;
    if (/^\/share\/[a-zA-Z0-9_%-]+$/.test(href)) return true;
    try {
      const u = new URL(href);
      return u.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function appendLinkedText(container, text) {
    const raw = String(text || '');
    const tokenRegex = /(\/share\/[a-zA-Z0-9_%-]+|https:\/\/[^\s<>]+)/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRegex.exec(raw)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(raw.slice(lastIndex, match.index)));
      }
      let rawUrl = match[0];
      let trailing = '';
      while (rawUrl.length > 0 && /[.,;:!?)\]]$/.test(rawUrl)) {
        trailing = rawUrl.slice(-1) + trailing;
        rawUrl = rawUrl.slice(0, -1);
      }
      if (isSafeChatLink(rawUrl)) {
        const a = document.createElement('a');
        a.className = 'ai-chat-link';
        a.href = rawUrl;
        if (rawUrl.startsWith('https://')) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        a.textContent = rawUrl.startsWith('/share/') ? 'Open Release' : rawUrl;
        container.appendChild(a);
      } else {
        container.appendChild(document.createTextNode(rawUrl));
      }
      if (trailing) {
        container.appendChild(document.createTextNode(trailing));
      }
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < raw.length) {
      container.appendChild(document.createTextNode(raw.slice(lastIndex)));
    }
  }

  function appendBoldAndLinkedText(container, text) {
    const str = String(text || '');
    const boldRegex = /\*\*([^*\n]+?)\*\*/g;
    let lastIndex = 0;
    let match;
    while ((match = boldRegex.exec(str)) !== null) {
      if (match.index > lastIndex) {
        appendLinkedText(container, str.slice(lastIndex, match.index));
      }
      const strong = document.createElement('strong');
      appendLinkedText(strong, match[1]);
      container.appendChild(strong);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < str.length) {
      appendLinkedText(container, str.slice(lastIndex));
    }
  }

  function appendFormattedRuns(container, line) {
    const str = String(line || '');
    const codeRegex = /`([^`\n]+?)`/g;
    let lastIndex = 0;
    let match;
    while ((match = codeRegex.exec(str)) !== null) {
      if (match.index > lastIndex) {
        appendBoldAndLinkedText(container, str.slice(lastIndex, match.index));
      }
      const codeEl = document.createElement('code');
      codeEl.className = 'ai-inline-code';
      codeEl.textContent = match[1];
      container.appendChild(codeEl);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < str.length) {
      appendBoldAndLinkedText(container, str.slice(lastIndex));
    }
  }

  function buildMessageBody(text) {
    const wrap = document.createElement('div');
    wrap.className = 'ai-msg-text';
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      const headingMatch = rawLine.match(/^\s{0,3}#{1,4}\s+(.+)$/);
      const bulletMatch = rawLine.match(/^\s*[-*•]\s+(.+)$/);
      const orderedMatch = rawLine.match(/^\s*(\d+\.)\s+(.+)$/);

      if (headingMatch) {
        const headingEl = document.createElement('div');
        headingEl.className = 'ai-msg-heading';
        appendFormattedRuns(headingEl, headingMatch[1]);
        wrap.appendChild(headingEl);
      } else if (bulletMatch) {
        const row = document.createElement('div');
        row.className = 'ai-msg-bullet';
        const marker = document.createElement('span');
        marker.className = 'ai-msg-bullet-mark';
        marker.textContent = '•';
        const content = document.createElement('span');
        content.className = 'ai-msg-bullet-text';
        appendFormattedRuns(content, bulletMatch[1]);
        row.appendChild(marker);
        row.appendChild(content);
        wrap.appendChild(row);
      } else if (orderedMatch) {
        const row = document.createElement('div');
        row.className = 'ai-msg-bullet';
        const marker = document.createElement('span');
        marker.className = 'ai-msg-bullet-mark is-num';
        marker.textContent = orderedMatch[1];
        const content = document.createElement('span');
        content.className = 'ai-msg-bullet-text';
        appendFormattedRuns(content, orderedMatch[2]);
        row.appendChild(marker);
        row.appendChild(content);
        wrap.appendChild(row);
      } else if (rawLine.trim() === '') {
        const spacer = document.createElement('div');
        spacer.className = 'ai-msg-spacer';
        wrap.appendChild(spacer);
      } else {
        const lineEl = document.createElement('div');
        lineEl.className = 'ai-msg-line';
        appendFormattedRuns(lineEl, rawLine);
        wrap.appendChild(lineEl);
      }
    }
    return wrap;
  }

  // Build root floating widget
  const root = document.createElement('div');
  root.id = 'ai-chat-root';
  root.className = 'ai-chat-root';

  const backdrop = document.createElement('div');
  backdrop.className = 'ai-chat-backdrop';
  backdrop.hidden = true;

  const panel = document.createElement('section');
  panel.id = 'ai-chat-panel';
  panel.className = 'ai-chat-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  panel.setAttribute('aria-label', 'Store AI Assistant');
  panel.hidden = true;

  // Header
  const header = document.createElement('div');
  header.className = 'ai-chat-header';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'ai-chat-title-group';
  const titleEl = document.createElement('h2');
  titleEl.className = 'ai-chat-title';
  const subEl = document.createElement('p');
  subEl.className = 'ai-chat-sub';
  titleGroup.appendChild(titleEl);
  titleGroup.appendChild(subEl);

  const headerActions = document.createElement('div');
  headerActions.className = 'ai-chat-header-actions';

  const langBtn = document.createElement('button');
  langBtn.type = 'button';
  langBtn.id = 'ai-chat-lang-btn';
  langBtn.className = 'ai-chat-icon-btn ai-chat-lang-btn';
  langBtn.setAttribute('aria-label', 'Change All Language');
  langBtn.setAttribute('aria-expanded', 'false');
  langBtn.setAttribute('aria-controls', 'ai-chat-lang-menu');
  langBtn.title = 'Change All Language';
  langBtn.appendChild(
    createSvgIcon(
      [
        { tag: 'circle', attrs: { cx: '12', cy: '12', r: '10' } },
        { tag: 'line', attrs: { x1: '2', y1: '12', x2: '22', y2: '12' } },
        { tag: 'path', attrs: { d: 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' } },
      ],
      14
    )
  );
  const langBtnLabel = document.createElement('span');
  langBtn.appendChild(langBtnLabel);

  const expandBtn = document.createElement('button');
  expandBtn.type = 'button';
  expandBtn.className = 'ai-chat-icon-btn ai-chat-expand-btn';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'ai-chat-icon-btn';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'ai-chat-icon-btn ai-chat-close-btn';
  closeBtn.setAttribute('aria-label', 'Close assistant');
  closeBtn.appendChild(
    createSvgIcon(
      [
        { tag: 'line', attrs: { x1: '18', y1: '6', x2: '6', y2: '18' } },
        { tag: 'line', attrs: { x1: '6', y1: '6', x2: '18', y2: '18' } },
      ],
      18
    )
  );

  headerActions.appendChild(langBtn);
  headerActions.appendChild(expandBtn);
  headerActions.appendChild(clearBtn);
  headerActions.appendChild(closeBtn);
  header.appendChild(titleGroup);
  header.appendChild(headerActions);

  // Language switcher menu inside panel
  const langMenu = document.createElement('div');
  langMenu.id = 'ai-chat-lang-menu';
  langMenu.className = 'ai-chat-lang-menu';
  langMenu.setAttribute('role', 'region');
  langMenu.setAttribute('aria-label', 'Change All Language');
  langMenu.hidden = true;

  const langMenuHead = document.createElement('div');
  langMenuHead.className = 'ai-chat-lang-menu-head';
  const langMenuTitle = document.createElement('span');
  langMenuTitle.className = 'ai-chat-lang-menu-title';
  const langMenuClose = document.createElement('button');
  langMenuClose.type = 'button';
  langMenuClose.className = 'ai-chat-lang-close';
  langMenuClose.textContent = '×';
  langMenuClose.setAttribute('aria-label', 'Close language menu');
  langMenuHead.appendChild(langMenuTitle);
  langMenuHead.appendChild(langMenuClose);

  const langSearch = document.createElement('input');
  langSearch.type = 'search';
  langSearch.id = 'ai-chat-lang-search';
  langSearch.className = 'ai-chat-lang-search';
  langSearch.autocomplete = 'off';

  const langGrid = document.createElement('div');
  langGrid.className = 'ai-chat-lang-grid';

  langMenu.appendChild(langMenuHead);
  langMenu.appendChild(langSearch);
  langMenu.appendChild(langGrid);

  // Messages area
  const messagesEl = document.createElement('div');
  messagesEl.id = 'ai-chat-messages';
  messagesEl.className = 'ai-chat-messages';
  messagesEl.setAttribute('aria-live', 'polite');

  // Inline error bar
  const errorBar = document.createElement('div');
  errorBar.className = 'ai-chat-error';
  errorBar.setAttribute('role', 'alert');
  errorBar.hidden = true;

  const errorText = document.createElement('span');
  errorText.className = 'ai-chat-error-text';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'ai-chat-retry-btn';

  errorBar.appendChild(errorText);
  errorBar.appendChild(retryBtn);

  // Composer form
  const form = document.createElement('form');
  form.className = 'ai-chat-composer';

  const inputLabel = document.createElement('label');
  inputLabel.className = 'sr-only';
  inputLabel.setAttribute('for', 'ai-chat-input');
  inputLabel.textContent = 'Ask a question about the Store';

  const inputEl = document.createElement('textarea');
  inputEl.id = 'ai-chat-input';
  inputEl.className = 'ai-chat-input';
  inputEl.rows = 1;
  inputEl.maxLength = MAX_INPUT_CHARS;

  const sendBtn = document.createElement('button');
  sendBtn.type = 'submit';
  sendBtn.id = 'ai-chat-send';
  sendBtn.className = 'ai-chat-send-btn';
  sendBtn.setAttribute('aria-label', 'Send message');
  sendBtn.appendChild(
    createSvgIcon(
      [
        { tag: 'line', attrs: { x1: '22', y1: '2', x2: '11', y2: '13' } },
        { tag: 'polygon', attrs: { points: '22 2 15 22 11 13 2 9 22 2' } },
      ],
      17
    )
  );

  form.appendChild(inputLabel);
  form.appendChild(inputEl);
  form.appendChild(sendBtn);

  panel.appendChild(header);
  panel.appendChild(langMenu);
  panel.appendChild(messagesEl);
  panel.appendChild(errorBar);
  panel.appendChild(form);

  // Floating greeting callout emerging above the launcher button
  const callout = document.createElement('div');
  callout.id = 'ai-chat-callout';
  callout.className = 'ai-chat-callout';
  callout.setAttribute('role', 'region');
  callout.setAttribute('aria-label', 'Store AI Assistant greeting');

  const calloutBtn = document.createElement('button');
  calloutBtn.type = 'button';
  calloutBtn.className = 'ai-chat-callout-btn';

  const calloutHi = document.createElement('div');
  calloutHi.className = 'ai-chat-callout-hi';

  const calloutSub = document.createElement('div');
  calloutSub.className = 'ai-chat-callout-sub';

  calloutBtn.appendChild(calloutHi);
  calloutBtn.appendChild(calloutSub);

  const calloutClose = document.createElement('button');
  calloutClose.type = 'button';
  calloutClose.className = 'ai-chat-callout-close';
  calloutClose.setAttribute('aria-label', 'Dismiss greeting');
  calloutClose.textContent = '×';

  callout.appendChild(calloutBtn);
  callout.appendChild(calloutClose);

  // Launcher button
  const launcher = document.createElement('button');
  launcher.type = 'button';
  launcher.id = 'ai-chat-launcher';
  launcher.className = 'ai-chat-launcher';
  launcher.setAttribute('aria-expanded', 'false');
  launcher.setAttribute('aria-controls', 'ai-chat-panel');
  launcher.appendChild(
    createSvgIcon(
      [
        {
          tag: 'path',
          attrs: {
            d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
          },
        },
      ],
      18
    )
  );
  const launcherLabel = document.createElement('span');
  launcher.appendChild(launcherLabel);

  root.appendChild(backdrop);
  root.appendChild(panel);
  root.appendChild(callout);
  root.appendChild(launcher);
  document.body.appendChild(root);

  function syncCalloutVisibility() {
    callout.hidden = isOpen || isCalloutDismissed;
  }

  function syncSubtitle() {
    const pack = getLangPack(currentLang);
    const base = contextModTitle ? pack.subModPrefix + ' ' + contextModTitle : pack.subStore;
    if (!assistantStatus.loaded) {
      subEl.textContent = base;
      return;
    }
    if (!assistantStatus.configured) {
      subEl.textContent = 'Offline · Add AI provider in Admin Panel';
      return;
    }
    if (assistantStatus.activeModel) {
      const stateLabel = assistantStatus.activeModelOnline ? 'Online' : 'Offline';
      const pingPart = (assistantStatus.activeModelOnline && assistantStatus.activeModelLatencyMs > 0)
        ? ' · ' + Math.round(assistantStatus.activeModelLatencyMs) + ' ms'
        : '';
      subEl.textContent = base + ' · ' + assistantStatus.activeModel + ' · ' + stateLabel + pingPart;
      return;
    }
    subEl.textContent = base;
  }

  function renderLanguageOptions() {
    const query = String(langSearch.value || '').trim().toLowerCase();
    langGrid.replaceChildren();
    const filtered = LANGUAGES.filter((item) => {
      if (!query) return true;
      return (
        item.code.includes(query) ||
        item.name.toLowerCase().includes(query) ||
        item.native.toLowerCase().includes(query) ||
        item.short.toLowerCase().includes(query)
      );
    });
    for (const item of filtered) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-chat-lang-option' + (item.code === currentLang ? ' is-active' : '');
      btn.setAttribute('data-lang-code', item.code);

      const main = document.createElement('span');
      main.className = 'ai-chat-lang-opt-name';
      main.textContent = item.native;

      const badge = document.createElement('span');
      badge.className = 'ai-chat-lang-opt-code mono';
      badge.textContent = item.short;

      btn.appendChild(main);
      btn.appendChild(badge);
      btn.addEventListener('click', () => {
        setLanguage(item.code);
        setLangMenuOpen(false);
        showLocalToast(item.native);
      });
      langGrid.appendChild(btn);
    }
  }

  function applyLanguageUi() {
    const pack = getLangPack(currentLang);
    titleEl.textContent = pack.title;
    launcherLabel.textContent = pack.launcher;
    calloutHi.textContent = pack.calloutHi || 'Hi! How can I help you?';
    calloutSub.textContent = pack.calloutSub || "I'm Ai Assistant DarkRed Mediafire Store";
    langBtnLabel.textContent = pack.short;
    langBtn.classList.toggle('is-active', currentLang !== 'auto');
    clearBtn.textContent = pack.clear;
    clearBtn.title = pack.clear;
    expandBtn.textContent = isExpanded ? pack.compact : pack.expand;
    expandBtn.title = isExpanded ? pack.compact : pack.expand;
    retryBtn.textContent = pack.retry;
    inputEl.placeholder = pack.placeholder;
    langMenuTitle.textContent = pack.langMenuTitle;
    langSearch.placeholder = pack.langSearchPlaceholder;
    panel.dir = currentLang === 'ar' ? 'rtl' : 'ltr';
    syncCalloutVisibility();
    syncSubtitle();
    renderLanguageOptions();
    renderMessages();
  }

  function setLanguage(code) {
    const pack = getLangPack(code);
    currentLang = pack.code;
    saveLanguage(currentLang);
    applyLanguageUi();
  }

  function setLangMenuOpen(nextOpen) {
    isLangMenuOpen = Boolean(nextOpen);
    langMenu.hidden = !isLangMenuOpen;
    langBtn.setAttribute('aria-expanded', isLangMenuOpen ? 'true' : 'false');
    if (isLangMenuOpen) {
      langSearch.value = '';
      renderLanguageOptions();
      window.setTimeout(() => langSearch.focus(), 40);
    }
  }

  async function refreshAssistantStatus() {
    try {
      const res = await fetch('/api/chat/status', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        assistantStatus = {
          loaded: true,
          configured: Boolean(data.configured),
          activeModel: typeof data.activeModel === 'string' ? data.activeModel : '',
          activeModelOnline: typeof data.activeModelOnline === 'boolean' ? data.activeModelOnline : Boolean(data.configured),
          activeModelLatencyMs: Number(data.activeModelLatencyMs) > 0 ? Math.round(Number(data.activeModelLatencyMs)) : 0,
          activeModelVerified: Boolean(data.activeModelVerified),
        };
        if (Number(data.maxInputChars) > 0) {
          inputEl.maxLength = Number(data.maxInputChars);
        }
        syncSubtitle();
      }
    } catch {
      // Keep default subtitle silently
    }
  }

  function getSuggestions() {
    const pack = getLangPack(currentLang);
    if (contextModTitle) {
      return pack.suggestionsMod.map((s) => s.replace('{mod}', contextModTitle));
    }
    return pack.suggestionsStore.slice();
  }

  function autoResizeInput() {
    inputEl.style.height = 'auto';
    const nextH = Math.min(Math.max(inputEl.scrollHeight, 42), 140);
    inputEl.style.height = nextH + 'px';
  }

  function syncSendDisabled() {
    sendBtn.disabled = isSending || inputEl.value.trim().length === 0;
  }

  function setError(message, failedText) {
    lastFailedText = failedText || '';
    if (message) {
      errorText.textContent = message;
      errorBar.hidden = false;
      retryBtn.hidden = !lastFailedText;
    } else {
      errorText.textContent = '';
      errorBar.hidden = true;
      retryBtn.hidden = true;
    }
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  async function copyAssistantText(text, btn) {
    const pack = getLangPack(currentLang);
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = pack.copied;
      btn.classList.add('is-copied');
      window.setTimeout(() => {
        btn.textContent = getLangPack(currentLang).copy;
        btn.classList.remove('is-copied');
      }, 1600);
    } catch {
      showLocalToast('Copy not available on this browser.');
    }
  }

  function renderMessages() {
    const pack = getLangPack(currentLang);
    messagesEl.replaceChildren();
    clearBtn.disabled = messages.length === 0 || isSending;

    if (messages.length === 0 && !isSending) {
      const welcome = document.createElement('div');
      welcome.className = 'ai-chat-welcome';

      const heading = document.createElement('p');
      heading.className = 'ai-chat-welcome-title';
      heading.textContent = pack.welcomeTitle;

      const body = document.createElement('p');
      body.className = 'ai-chat-welcome-copy';
      body.textContent = contextModTitle
        ? pack.welcomeMod.replace('{mod}', contextModTitle)
        : pack.welcomeStore;

      const chips = document.createElement('div');
      chips.className = 'ai-chat-suggestions';
      for (const promptText of getSuggestions()) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ai-chat-suggestion';
        chip.textContent = promptText;
        chip.addEventListener('click', () => {
          setLangMenuOpen(false);
          void submitMessage(promptText);
        });
        chips.appendChild(chip);
      }

      welcome.appendChild(heading);
      welcome.appendChild(body);
      welcome.appendChild(chips);
      messagesEl.appendChild(welcome);
      return;
    }

    for (const msg of messages) {
      const row = document.createElement('div');
      row.className = 'ai-msg-row ' + (msg.role === 'user' ? 'is-user' : 'is-assistant');

      const bubble = document.createElement('div');
      bubble.className = 'ai-msg-bubble';

      if (msg.role === 'assistant') {
        const author = document.createElement('div');
        author.className = 'ai-msg-author';
        author.textContent = pack.authorLabel || 'Ai Assistant · DarkRed Mediafire Store';
        bubble.appendChild(author);
      }

      bubble.appendChild(buildMessageBody(msg.content));

      if (msg.role === 'assistant') {
        const actions = document.createElement('div');
        actions.className = 'ai-msg-actions';

        if (msg.model) {
          const modelTag = document.createElement('span');
          modelTag.className = 'ai-msg-model mono tabular';
          modelTag.textContent = msg.latencyMs > 0
            ? msg.model + ' · ' + Math.round(msg.latencyMs) + ' ms'
            : msg.model;
          actions.appendChild(modelTag);
        }

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'ai-copy-btn';
        copyBtn.textContent = pack.copy;
        copyBtn.addEventListener('click', () => {
          void copyAssistantText(msg.content, copyBtn);
        });
        actions.appendChild(copyBtn);
        bubble.appendChild(actions);
      }

      row.appendChild(bubble);
      messagesEl.appendChild(row);
    }

    if (isSending) {
      const row = document.createElement('div');
      row.className = 'ai-msg-row is-assistant';

      const bubble = document.createElement('div');
      bubble.className = 'ai-msg-bubble ai-loading-card';
      bubble.setAttribute('role', 'status');
      bubble.setAttribute('aria-live', 'polite');

      const author = document.createElement('div');
      author.className = 'ai-msg-author';
      author.textContent = pack.authorLabel || 'Ai Assistant · DarkRed Mediafire Store';

      const head = document.createElement('div');
      head.className = 'ai-loading-head';

      const bars = document.createElement('span');
      bars.className = 'ai-loading-bars';
      bars.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 3; i += 1) {
        const bar = document.createElement('span');
        bar.className = 'ai-loading-bar';
        bars.appendChild(bar);
      }

      const labelEl = document.createElement('span');
      labelEl.className = 'ai-loading-label mono';
      const activeM = assistantStatus.activeModel || 'AI Model';
      labelEl.textContent = (pack.replyingFromPrefix || 'Replying from') + ' ' + activeM + '...';

      const timerEl = document.createElement('span');
      timerEl.className = 'ai-loading-timer mono tabular';
      timerEl.textContent = '0.0s';

      head.appendChild(bars);
      head.appendChild(labelEl);
      head.appendChild(timerEl);

      const skel = document.createElement('div');
      skel.className = 'ai-loading-skel-wrap';
      skel.setAttribute('aria-hidden', 'true');
      const widths = ['w-92', 'w-76', 'w-52'];
      for (const wClass of widths) {
        const line = document.createElement('div');
        line.className = 'ai-loading-skel ' + wClass;
        skel.appendChild(line);
      }

      bubble.appendChild(author);
      bubble.appendChild(head);
      bubble.appendChild(skel);
      row.appendChild(bubble);
      messagesEl.appendChild(row);
      startLoadingTimer(timerEl);
    } else {
      stopLoadingTimer();
    }

    scrollToBottom();
  }

  function setOpen(nextOpen) {
    isOpen = Boolean(nextOpen);
    panel.hidden = !isOpen;
    backdrop.hidden = !isOpen;
    launcher.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    root.classList.toggle('is-open', isOpen);
    syncCalloutVisibility();
    if (!isOpen) {
      setLangMenuOpen(false);
    }
    if (isOpen) {
      void refreshAssistantStatus();
      renderMessages();
      autoResizeInput();
      syncSendDisabled();
      window.setTimeout(() => {
        inputEl.focus();
        scrollToBottom();
      }, 60);
    } else {
      launcher.focus();
    }
  }

  async function submitMessage(rawText, options) {
    const opts = options || {};
    const limit = Number(inputEl.maxLength) > 0 ? Number(inputEl.maxLength) : MAX_INPUT_CHARS;
    const text = String(rawText || '').trim().slice(0, limit);
    if (!text || isSending) return;

    setLangMenuOpen(false);
    setError('', '');
    if (!opts.isRetry) {
      messages.push({
        role: 'user',
        content: text,
        createdAt: new Date().toISOString(),
      });
      if (messages.length > MAX_STORED_MESSAGES) {
        messages = messages.slice(-MAX_STORED_MESSAGES);
      }
      saveHistory();
      inputEl.value = '';
      autoResizeInput();
    }

    isSending = true;
    loadingStartedAt = Date.now();
    syncSendDisabled();
    renderMessages();

    const payloadMessages = messages.slice(-MAX_SEND_MESSAGES).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: payloadMessages,
          contextModId: contextModId || undefined,
          language: currentLang,
        }),
      });
      const rawBody = await res.text();
      let data = null;
      try {
        data = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        data = null;
      }
      if (!res.ok || !data || !data.ok || !data.reply) {
        let msg = '';
        if (data && typeof data.error === 'string' && data.error) {
          msg = data.error;
        } else if (res.status === 404) {
          msg = 'AI Assistant API is not live on this server yet (404). Redeploy the latest code.';
        } else if (res.status === 503) {
          msg = 'AI Assistant is not configured yet. Add a provider in Admin Panel.';
        } else if (res.status === 429) {
          msg = 'Too many messages right now. Please wait a minute and try again.';
        } else if (!res.ok) {
          msg = 'AI Assistant error (HTTP ' + res.status + '). Check your provider settings in Admin Panel.';
        } else {
          msg = 'Unable to get a reply right now. Please try again.';
        }
        setError(msg, text);
        return;
      }

      const replyModel = typeof data.model === 'string' ? data.model : assistantStatus.activeModel;
      const replyLatencyMs = Number(data.latencyMs) > 0
        ? Math.round(Number(data.latencyMs))
        : Math.max(1, Date.now() - loadingStartedAt);
      if (replyModel) {
        assistantStatus.loaded = true;
        assistantStatus.configured = true;
        assistantStatus.activeModel = replyModel;
        assistantStatus.activeModelOnline = true;
        assistantStatus.activeModelLatencyMs = replyLatencyMs;
        assistantStatus.activeModelVerified = true;
        syncSubtitle();
      }

      messages.push({
        role: 'assistant',
        content: String(data.reply).trim(),
        model: replyModel || '',
        latencyMs: replyLatencyMs,
        createdAt: new Date().toISOString(),
      });
      if (messages.length > MAX_STORED_MESSAGES) {
        messages = messages.slice(-MAX_STORED_MESSAGES);
      }
      saveHistory();
    } catch {
      setError('Network error reaching the Store Assistant. Please try again.', text);
    } finally {
      isSending = false;
      loadingStartedAt = 0;
      stopLoadingTimer();
      syncSendDisabled();
      renderMessages();
    }
  }

  langBtn.addEventListener('click', () => {
    setLangMenuOpen(!isLangMenuOpen);
  });

  langMenuClose.addEventListener('click', () => {
    setLangMenuOpen(false);
  });

  langSearch.addEventListener('input', () => {
    renderLanguageOptions();
  });

  expandBtn.addEventListener('click', () => {
    const pack = getLangPack(currentLang);
    isExpanded = !isExpanded;
    panel.classList.toggle('is-expanded', isExpanded);
    expandBtn.textContent = isExpanded ? pack.compact : pack.expand;
    expandBtn.setAttribute('aria-label', isExpanded ? pack.compact : pack.expand);
    scrollToBottom();
  });

  calloutBtn.addEventListener('click', () => setOpen(true));
  calloutClose.addEventListener('click', () => {
    isCalloutDismissed = true;
    try {
      window.sessionStorage.setItem(CALLOUT_DISMISS_KEY, '1');
    } catch {
      // Ignore storage errors
    }
    syncCalloutVisibility();
  });

  launcher.addEventListener('click', () => setOpen(!isOpen));
  closeBtn.addEventListener('click', () => setOpen(false));
  backdrop.addEventListener('click', () => setOpen(false));

  clearBtn.addEventListener('click', () => {
    if (isSending) return;
    messages = [];
    setError('', '');
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    renderMessages();
    showLocalToast(getLangPack(currentLang).clearedToast);
  });

  retryBtn.addEventListener('click', () => {
    if (!lastFailedText || isSending) return;
    void submitMessage(lastFailedText, { isRetry: true });
  });

  inputEl.addEventListener('input', () => {
    autoResizeInput();
    syncSendDisabled();
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitMessage(inputEl.value);
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitMessage(inputEl.value);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) {
      if (isLangMenuOpen) {
        setLangMenuOpen(false);
      } else {
        setOpen(false);
      }
    }
  });

  applyLanguageUi();
  syncSendDisabled();
  void refreshAssistantStatus();
})();

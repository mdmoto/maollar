/**
 * 本地开发用的示例目录：四家已审核的商家、六个在售商品、运费设置。
 * 全部通过公开接口写入（和真实商家、管理员走同一条路径），图片是 scripts/dev-assets 里的示意图。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };
const asset = (name: string) => readFileSync(fileURLToPath(new URL(`./dev-assets/${name}`, import.meta.url)));

type L = Record<string, string>;
type SeedSku = { attributes: Record<string, string>; images: string[]; facts: { key: string; value: string | L; unit?: string }[]; cny: string; moq: number; days: number; evidence?: { file: string; kind: string; factKeys: string[] } };
type SeedProduct = { category: string; title: L; description: L; skus: SeedSku[]; /** 只盖章、不审核：留在后台的待审核队列里 */ pendingReview?: boolean };
type SeedSupplier = { /** 只提交资料、不审核 */ pendingReview?: boolean; email: string; zh: string; en: string; province: string; city: string; categories: string[]; ship: Record<"US" | "TH" | "SA", "platform" | "own" | null>; products: SeedProduct[] };

const origin = { key: "schema:countryOfOrigin", value: "CN" };

export const SEED: SeedSupplier[] = [
  {
    email: "anji@seed.dev",
    zh: "安吉竹林家居有限公司",
    en: "Anji Zhulin Homeware Co., Ltd.",
    province: "浙江",
    city: "湖州",
    categories: ["home.kitchen"],
    ship: { US: "platform", TH: "own", SA: "platform" },
    products: [
      {
        category: "home.kitchen.cutting-boards",
        title: { en: "Moso bamboo cutting board, 38 × 28 cm", th: "เขียงไม้ไผ่ Moso ขนาด 38 × 28 ซม.", ar: "لوح تقطيع من خيزران موسو، 38 × 28 سم", zh: "毛竹砧板 38×28 厘米" },
        description: {
          en: "Edge-grain moso bamboo, pressed and finished with food-grade mineral oil. Juice groove on one side, flat on the other. Hand wash only.",
          th: "ไม้ไผ่ Moso อัดแน่น เคลือบน้ำมันแร่ระดับฟู้ดเกรด ด้านหนึ่งมีร่องรับน้ำ อีกด้านเรียบ ล้างด้วยมือเท่านั้น",
          ar: "خيزران موسو مضغوط ومعالج بزيت معدني صالح للطعام. مجرى للعصارة على جهة وسطح مستوٍ على الأخرى. يُغسل باليد فقط.",
          zh: "毛竹侧拼压制，食品级矿物油处理。一面带导流槽，一面平面。仅限手洗。",
        },
        skus: [
          {
            attributes: {},
            images: ["board.jpg", "board-2.jpg"],
            facts: [
              { key: "schema:material", value: { en: "Moso bamboo", th: "ไม้ไผ่ Moso", ar: "خيزران موسو", zh: "毛竹" } },
              { key: "schema:width", value: "38", unit: "CMT" },
              { key: "schema:depth", value: "28", unit: "CMT" },
              { key: "schema:height", value: "1.8", unit: "CMT" },
              { key: "schema:weight", value: "0.95", unit: "KGM" },
              { key: "x:packageWeight", value: "1.1", unit: "KGM" },
              origin,
            ],
            cny: "45",
            moq: 1,
            days: 3,
          },
        ],
      },
      {
        category: "home.kitchen.cookware",
        title: { en: "Bamboo steamer, 2 tiers with lid, 25 cm", th: "ซึ้งไม้ไผ่ 2 ชั้นพร้อมฝา 25 ซม.", ar: "سلة تبخير من الخيزران بطبقتين وغطاء، 25 سم", zh: "竹蒸笼 两层带盖 25 厘米" },
        description: { en: "Hand-woven bamboo, two stacking tiers and a lid. Fits a 26–28 cm wok or pot. Line with paper or cabbage leaves for dumplings.", th: "สานด้วยมือจากไม้ไผ่ สองชั้นซ้อนกันพร้อมฝา ใช้กับกระทะหรือหม้อ 26–28 ซม. รองด้วยกระดาษหรือใบกะหล่ำเมื่อนึ่งเกี๊ยว", ar: "خيزران منسوج يدويًا، طبقتان متراكبتان وغطاء. يناسب مقلاة أو قدرًا بقطر 26–28 سم. ضع ورقًا أو أوراق ملفوف عند تبخير الزلابية.", zh: "手工编织竹蒸笼，两层可叠加带盖，适合 26–28 厘米炒锅或汤锅。蒸饺子时垫纸或白菜叶。" },
        skus: [{ attributes: {}, images: ["steamer.jpg"], facts: [{ key: "schema:material", value: { en: "Bamboo", th: "ไม้ไผ่", ar: "خيزران", zh: "竹" } }, { key: "schema:width", value: "25", unit: "CMT" }, { key: "x:packageWeight", value: "0.9", unit: "KGM" }, origin], cny: "38", moq: 1, days: 4 }],
      },
      {
        category: "home.kitchen.utensils",
        title: { en: "Bamboo kitchen utensil set, 4 pieces", th: "ชุดเครื่องครัวไม้ไผ่ 4 ชิ้น", ar: "طقم أدوات مطبخ من الخيزران، 4 قطع", zh: "竹制厨具四件套" },
        description: { en: "Spoon, spatula, fork and slotted spoon, 30 cm long. Carbonised bamboo, oiled; safe on non-stick pans.", th: "ทัพพี ตะหลิว ส้อม และกระบวยมีรู ยาว 30 ซม. ไม้ไผ่อบคาร์บอนเคลือบน้ำมัน ใช้กับกระทะเคลือบได้", ar: "ملعقة ومقلاة وشوكة ومصفاة، بطول 30 سم. خيزران مُكربن ومزيّت، آمن على المقالي غير اللاصقة.", zh: "汤勺、锅铲、叉、漏勺，长 30 厘米。炭化竹上油处理，不伤不粘锅。" },
        skus: [{ attributes: {}, images: ["utensils.jpg"], facts: [{ key: "schema:material", value: { en: "Carbonised bamboo", th: "ไม้ไผ่อบคาร์บอน", ar: "خيزران مُكربن", zh: "炭化竹" } }, { key: "schema:depth", value: "30", unit: "CMT" }, { key: "x:packageWeight", value: "0.35", unit: "KGM" }, origin], cny: "16", moq: 2, days: 3 }],
      },
    ],
  },
  {
    email: "jdz@seed.dev",
    zh: "景德镇青白瓷业有限公司",
    en: "Jingdezhen Qingbai Ceramics Co., Ltd.",
    province: "江西",
    city: "景德镇",
    categories: ["home.kitchen.drinkware"],
    ship: { US: "platform", TH: "platform", SA: "platform" },
    products: [
      {
        category: "home.kitchen.drinkware",
        title: { en: "Stoneware mug, 350 ml", th: "แก้วมัคสโตนแวร์ 350 มล.", ar: "كوب من الخزف الحجري، 350 مل", zh: "炻器马克杯 350 毫升" },
        description: {
          en: "Wheel-thrown in Jingdezhen and fired at 1280 °C. Lead- and cadmium-free glaze; the test report is attached. Microwave and dishwasher safe.",
          th: "ขึ้นรูปด้วยแป้นหมุนที่จิ่งเต๋อเจิ้น เผาที่ 1280 °C เคลือบปลอดสารตะกั่วและแคดเมียม มีรายงานผลทดสอบแนบมา เข้าไมโครเวฟและเครื่องล้างจานได้",
          ar: "مصنوع على الدولاب في جينغدتشن ومحروق على 1280 °م. طلاء خالٍ من الرصاص والكادميوم، وتقرير الفحص مرفق. آمن للميكروويف وغسالة الصحون.",
          zh: "景德镇拉坯成型，1280 °C 烧制。釉面无铅无镉，附检测报告。可微波、可洗碗机。",
        },
        skus: [
          {
            attributes: { color: "white" },
            images: ["mug-white.jpg"],
            facts: [
              { key: "schema:material", value: { en: "Stoneware", th: "สโตนแวร์", ar: "خزف حجري", zh: "炻器" } },
              { key: "schema:color", value: { en: "Glossy white", th: "ขาวเงา", ar: "أبيض لامع", zh: "亮白" } },
              { key: "gs1:netContent", value: "350", unit: "MLT" },
              { key: "x:packageWeight", value: "0.52", unit: "KGM" },
              origin,
            ],
            cny: "18",
            moq: 2,
            days: 5,
            evidence: { file: "report.pdf", kind: "test_report", factKeys: ["schema:material"] },
          },
          {
            attributes: { color: "celadon" },
            images: ["mug-celadon.jpg"],
            facts: [
              { key: "schema:material", value: { en: "Stoneware", th: "สโตนแวร์", ar: "خزف حجري", zh: "炻器" } },
              { key: "schema:color", value: { en: "Celadon", th: "เขียวศิลาดล", ar: "أخضر سيلادون", zh: "青瓷绿" } },
              { key: "gs1:netContent", value: "350", unit: "MLT" },
              { key: "x:packageWeight", value: "0.52", unit: "KGM" },
              origin,
            ],
            cny: "21",
            moq: 2,
            days: 5,
          },
        ],
      },
      {
        category: "home.kitchen.teaware",
        title: { en: "Blue-and-white porcelain teapot, 600 ml", th: "กาน้ำชาพอร์ซเลนลายครามขาว 600 มล.", ar: "إبريق شاي من البورسلين الأزرق والأبيض، 600 مل", zh: "青花瓷茶壶 600 毫升" },
        description: { en: "Hand-painted cobalt pattern under a clear glaze, fired at 1300 °C. Built-in strainer behind the spout.", th: "ลายครามวาดด้วยมือใต้เคลือบใส เผาที่ 1300 °C มีที่กรองในตัวหลังพวยกา", ar: "نقش كوبالت مرسوم يدويًا تحت طلاء شفاف، محروق على 1300 °م. مصفاة مدمجة خلف الصنبور.", zh: "手绘青花釉下彩，1300 °C 烧制，壶嘴内置滤孔。" },
        skus: [{ attributes: {}, images: ["teapot.jpg"], facts: [{ key: "schema:material", value: { en: "Porcelain", th: "พอร์ซเลน", ar: "بورسلين", zh: "瓷" } }, { key: "gs1:netContent", value: "600", unit: "MLT" }, { key: "x:packageWeight", value: "0.95", unit: "KGM" }, origin], cny: "58", moq: 1, days: 6 }],
      },
      {
        category: "home.kitchen.tableware",
        title: { en: "Rice bowls, set of 3, 11.5 cm", th: "ชามข้าว ชุด 3 ใบ 11.5 ซม.", ar: "أطباق أرز، طقم من 3، 11.5 سم", zh: "饭碗三只装 11.5 厘米" },
        description: { en: "Three glazes: white, sky blue and oat. 300 ml each, stackable, microwave and dishwasher safe.", th: "สามสี: ขาว ฟ้า และสีข้าวโอ๊ต ใบละ 300 มล. ซ้อนเก็บได้ เข้าไมโครเวฟและเครื่องล้างจานได้", ar: "ثلاثة ألوان: أبيض وأزرق سماوي وشوفاني. 300 مل لكل منها، قابلة للتكديس وآمنة للميكروويف وغسالة الصحون.", zh: "白、天青、燕麦三色釉，每只 300 毫升，可叠放，可微波可洗碗机。" },
        skus: [{ attributes: {}, images: ["bowls.jpg"], facts: [{ key: "schema:material", value: { en: "Stoneware", th: "สโตนแวร์", ar: "خزف حجري", zh: "炻器" } }, { key: "schema:width", value: "11.5", unit: "CMT" }, { key: "x:packageWeight", value: "1.2", unit: "KGM" }, origin], cny: "30", moq: 1, days: 5 }],
      },
    ],
  },
  {
    email: "yongkang@seed.dev",
    zh: "永康市恒温器皿厂",
    en: "Yongkang Hengwen Drinkware Factory",
    province: "浙江",
    city: "金华",
    categories: ["home.kitchen.drinkware"],
    ship: { US: "platform", TH: "platform", SA: null },
    products: [
      {
        category: "home.kitchen.drinkware",
        title: { en: "Vacuum-insulated bottle, 500 ml", th: "ขวดสุญญากาศเก็บอุณหภูมิ 500 มล.", ar: "قارورة معزولة بالفراغ، 500 مل", zh: "真空保温杯 500 毫升" },
        description: {
          en: "Double-wall 304 stainless steel. Keeps drinks hot for about 12 hours and cold for about 24. Powder-coated outside, leak-proof screw lid.",
          th: "สแตนเลส 304 ผนังสองชั้น เก็บความร้อนได้ราว 12 ชั่วโมง ความเย็นราว 24 ชั่วโมง ผิวนอกพ่นสี ฝาเกลียวกันรั่ว",
          ar: "فولاذ مقاوم للصدأ 304 بجدار مزدوج. يحفظ السخونة نحو 12 ساعة والبرودة نحو 24 ساعة. طلاء خارجي بودرة وغطاء لولبي محكم.",
          zh: "304 不锈钢双层真空，保温约 12 小时、保冷约 24 小时。外层喷粉，螺旋盖防漏。",
        },
        skus: (["navy", "sand"] as const).map((c) => ({
          attributes: { color: c },
          images: [`bottle-${c}.jpg`],
          facts: [
            { key: "schema:material", value: { en: "304 stainless steel", th: "สแตนเลส 304", ar: "فولاذ 304 مقاوم للصدأ", zh: "304 不锈钢" } },
            { key: "schema:color", value: c === "navy" ? { en: "Navy", th: "กรมท่า", ar: "كحلي", zh: "藏青" } : { en: "Sand", th: "สีทราย", ar: "رملي", zh: "沙色" } },
            { key: "gs1:netContent", value: "500", unit: "MLT" },
            { key: "x:packageWeight", value: "0.42", unit: "KGM" },
            origin,
          ],
          cny: "32",
          moq: 1,
          days: 4,
        })),
      },
      {
        category: "home.kitchen.cookware",
        title: { en: "Pre-seasoned cast-iron skillet, 26 cm", th: "กระทะเหล็กหล่อเคลือบน้ำมันแล้ว 26 ซม.", ar: "مقلاة من الحديد الزهر مُعالجة مسبقًا، 26 سم", zh: "预开锅铸铁平底锅 26 厘米" },
        description: { en: "Seasoned with vegetable oil, ready to use. Works on gas, induction and in the oven. Hand wash and dry.", th: "เคลือบน้ำมันพืชพร้อมใช้ ใช้ได้กับเตาแก๊ส เตาแม่เหล็กไฟฟ้า และเตาอบ ล้างด้วยมือแล้วเช็ดให้แห้ง", ar: "معالجة بزيت نباتي وجاهزة للاستخدام. تعمل على الغاز والحث وفي الفرن. تُغسل باليد وتُجفف.", zh: "植物油预开锅，可直接使用。燃气、电磁炉、烤箱均可。手洗后擦干。" },
        skus: [{ attributes: {}, images: ["skillet.jpg"], facts: [{ key: "schema:material", value: { en: "Cast iron", th: "เหล็กหล่อ", ar: "حديد زهر", zh: "铸铁" } }, { key: "schema:width", value: "26", unit: "CMT" }, { key: "schema:weight", value: "2.1", unit: "KGM" }, { key: "x:packageWeight", value: "2.5", unit: "KGM" }, origin], cny: "62", moq: 1, days: 4 }],
      },
    ],
  },
  {
    email: "gaoyang@seed.dev",
    zh: "高阳县棉麻纺织有限公司",
    en: "Gaoyang Cotton & Linen Textiles Co., Ltd.",
    province: "河北",
    city: "保定",
    categories: ["home.textiles"],
    ship: { US: "own", TH: "own", SA: "own" },
    products: [
      {
        category: "home.textiles.towels",
        title: { en: "Cotton waffle hand towel, 40 × 70 cm", th: "ผ้าขนหนูผ้าฝ้ายลายวาฟเฟิล 40 × 70 ซม.", ar: "منشفة يد قطنية بنسيج الوافل، 40 × 70 سم", zh: "纯棉华夫格毛巾 40×70 厘米" },
        description: {
          en: "Long-staple cotton woven in a waffle pattern; dries quickly and gets softer with washing. Blue stripe at one end.",
          th: "ฝ้ายใยยาวทอลายวาฟเฟิล แห้งเร็วและนุ่มขึ้นเมื่อซัก มีแถบสีน้ำเงินที่ปลายด้านหนึ่ง",
          ar: "قطن طويل التيلة منسوج بنقشة الوافل، يجف بسرعة ويزداد نعومة مع الغسل. شريط أزرق في أحد الطرفين.",
          zh: "长绒棉华夫格织法，速干，越洗越软。一端蓝色条纹。",
        },
        skus: [
          {
            attributes: {},
            images: ["towel.jpg"],
            facts: [
              { key: "schema:material", value: { en: "100% cotton", th: "ฝ้าย 100%", ar: "قطن 100%", zh: "100% 棉" } },
              { key: "schema:width", value: "40", unit: "CMT" },
              { key: "schema:depth", value: "70", unit: "CMT" },
              { key: "x:packageWeight", value: "0.18", unit: "KGM" },
              origin,
            ],
            cny: "15",
            moq: 3,
            days: 3,
          },
        ],
      },
      {
        category: "fashion.bags",
        title: { en: "Linen tote bag", th: "กระเป๋าผ้าลินิน", ar: "حقيبة كتف من الكتان", zh: "亚麻托特包" },
        description: {
          en: "Heavy linen-cotton canvas with an inside pocket. Holds about 10 kg. 38 × 42 cm, handles 60 cm.",
          th: "ผ้าแคนวาสลินินผสมฝ้ายแบบหนา มีช่องด้านใน รับน้ำหนักได้ราว 10 กก. ขนาด 38 × 42 ซม. สายยาว 60 ซม.",
          ar: "قماش كتان وقطن سميك مع جيب داخلي. يحمل نحو 10 كغ. المقاس 38 × 42 سم والمقابض 60 سم.",
          zh: "加厚棉麻帆布，带内袋，承重约 10 公斤。38×42 厘米，提手 60 厘米。",
        },
        skus: [
          {
            attributes: {},
            images: ["tote.jpg"],
            facts: [
              { key: "schema:material", value: { en: "Linen and cotton", th: "ลินินผสมฝ้าย", ar: "كتان وقطن", zh: "棉麻" } },
              { key: "schema:width", value: "38", unit: "CMT" },
              { key: "schema:height", value: "42", unit: "CMT" },
              { key: "x:packageWeight", value: "0.25", unit: "KGM" },
              origin,
            ],
            cny: "22",
            moq: 1,
            days: 3,
          },
        ],
      },
      {
        category: "home.textiles.aprons",
        title: { en: "Linen work apron with pockets", th: "ผ้ากันเปื้อนลินินมีกระเป๋า", ar: "مريلة عمل من الكتان بجيوب", zh: "亚麻工作围裙 带口袋" },
        description: { en: "Stonewashed linen, adjustable neck strap, long waist ties and a split front pocket. Fits most adults.", th: "ลินินฟอกนุ่ม สายคล้องคอปรับได้ สายผูกเอวยาว กระเป๋าหน้าแบ่งสองช่อง ใส่ได้กับผู้ใหญ่ส่วนใหญ่", ar: "كتان مغسول بالحجارة، حزام رقبة قابل للتعديل وأربطة خصر طويلة وجيب أمامي مقسوم. يناسب معظم البالغين.", zh: "水洗亚麻，挂脖可调，长腰带，前袋分两格，成人均码。" },
        skus: [{ attributes: {}, images: ["apron.jpg"], facts: [{ key: "schema:material", value: { en: "Linen", th: "ลินิน", ar: "كتان", zh: "亚麻" } }, { key: "schema:color", value: { en: "Moss green", th: "เขียวมอส", ar: "أخضر طحلبي", zh: "苔绿" } }, { key: "x:packageWeight", value: "0.3", unit: "KGM" }, origin], cny: "35", moq: 1, days: 3 }],
      },
      {
        category: "fashion.socks",
        title: { en: "Merino wool socks, 2 pairs", th: "ถุงเท้าขนแกะเมอริโน 2 คู่", ar: "جوارب من صوف المارينو، زوجان", zh: "美利奴羊毛袜 两双装" },
        description: { en: "70% merino wool, ribbed cuff and reinforced heel. One pair rust, one pair slate. EU 38–43.", th: "ขนแกะเมอริโน 70% ขอบยางยืดและส้นเสริม สีสนิมหนึ่งคู่ สีเทาอมฟ้าหนึ่งคู่ ไซส์ EU 38–43", ar: "70% صوف مارينو، حافة مضلعة وكعب مقوّى. زوج بلون الصدأ وزوج رمادي أزرق. مقاس أوروبي 38–43.", zh: "70% 美利奴羊毛，罗纹袜口，加固脚跟。铁锈红、石板蓝各一双，EU 38–43。" },
        skus: [{ attributes: {}, images: ["socks.jpg"], facts: [{ key: "schema:material", value: { en: "Merino wool blend", th: "ขนแกะเมอริโนผสม", ar: "مزيج صوف مارينو", zh: "美利奴羊毛混纺" } }, { key: "schema:size", value: "EU 38–43" }, { key: "x:packageWeight", value: "0.15", unit: "KGM" }, origin], cny: "24", moq: 2, days: 3 }],
      },
    ],
  },
];

// 后台待审核队列的示例：一家刚提交资料的商家、一件刚盖章的商品
SEED.push({
  pendingReview: true,
  email: "dehua@seed.dev",
  zh: "德化白瓷工艺厂",
  en: "Dehua Blanc de Chine Works",
  province: "福建",
  city: "泉州",
  categories: ["home.kitchen.teaware"],
  ship: { US: null, TH: null, SA: null },
  products: [],
});
SEED.find((x) => x.email === "gaoyang@seed.dev")!.products.push({
  pendingReview: true,
  category: "home.textiles.table",
  title: { en: "Linen napkins, set of 4", th: "ผ้าเช็ดปากลินิน ชุด 4 ผืน", ar: "مناديل كتان، طقم من 4", zh: "亚麻餐巾四条装" },
  description: { en: "Stonewashed linen, 45 × 45 cm, hemmed edges.", th: "ลินินฟอกนุ่ม 45 × 45 ซม. เย็บขอบ", ar: "كتان مغسول بالحجارة، 45 × 45 سم، بحواف مخيطة.", zh: "水洗亚麻，45×45 厘米，卷边。" },
  skus: [{ attributes: {}, images: ["towel.jpg"], facts: [{ key: "schema:material", value: { en: "Linen", th: "ลินิน", ar: "كتان", zh: "亚麻" } }, { key: "schema:width", value: "45", unit: "CMT" }, { key: "x:packageWeight", value: "0.2", unit: "KGM" }, origin], cny: "28", moq: 2, days: 4, evidence: { file: "report.pdf", kind: "certificate", factKeys: ["schema:material"] } }],
});

const OWN_RULE = { currency: "CNY", firstWeightKg: "0.5", firstPrice: "38", stepWeightKg: "0.5", stepPrice: "16", handlingDays: 2, transitDaysMin: 8, transitDaysMax: 15, carrier: "Yunexpress" };

export async function seedCatalog(app: App, lastCode: (email: string) => string | undefined) {
  async function call<T>(token: string | null, op: string, input: unknown): Promise<T> {
    const res = await app.request(`/v1/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID(), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(input),
    });
    const body = (await res.json()) as T & { error?: { code: string; message: string } };
    if (!res.ok) throw new Error(`${op}: ${body.error?.code} ${body.error?.message}`);
    return body;
  }
  async function get<T>(token: string, op: string, input: Record<string, string>): Promise<T> {
    const res = await app.request(`/v1/${op}?${new URLSearchParams(input)}`, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json()) as T & { error?: { code: string; message: string } };
    if (!res.ok) throw new Error(`${op}: ${body.error?.code} ${body.error?.message}`);
    return body;
  }
  async function signIn(email: string) {
    await call(null, "auth.requestCode", { email });
    return (await call<{ token: string }>(null, "auth.verifyCode", { email, code: lastCode(email) })).token;
  }
  async function upload(token: string, name: string) {
    const bytes = asset(name);
    const sha = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const mime = name.endsWith(".pdf") ? "application/pdf" : "image/jpeg";
    const res = await app.request(`/v1/files/${sha}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": mime, "content-length": String(bytes.length) }, body: bytes });
    if (!res.ok) throw new Error(`upload ${name}: ${await res.text()}`);
    return sha;
  }

  const admin = await signIn("admin@maollar.dev");
  let count = 0;
  for (const s of SEED) {
    const { supplierId } = await call<{ supplierId: string }>(admin, "supplier.invite", { email: s.email });
    const t = await signIn(s.email);
    await call(t, "supplier.join", { supplierId });
    await call(t, "supplier.updateProfile", { supplierId, companyName: s.zh, companyNameEn: s.en, province: s.province, city: s.city, categories: s.categories });
    await call(t, "supplier.addDocument", { supplierId, docType: "business_license", sha256: await upload(t, "report.pdf") });
    const sp = await get<{ contentHash: string }>(t, "supplier.attestationPreview", { supplierId });
    await call(t, "supplier.attest", { supplierId, contentHash: sp.contentHash });
    if (s.pendingReview) continue;
    await call(admin, "supplier.review", { supplierId, decision: "approve" });
    for (const [market, mode] of Object.entries(s.ship)) {
      if (!mode) continue;
      const rule = mode === "platform" ? { mode: "platform", carrier: "4px", handlingDays: 2 } : OWN_RULE;
      await call(t, "supplier.setShipping", { supplierId, market, rule });
    }
    for (const p of s.products) {
      const { productId } = await call<{ productId: string }>(t, "product.draft", { supplierId, title: p.title, category: p.category, description: p.description });
      for (const k of p.skus) {
        const mediaIds: string[] = [];
        for (const img of k.images) mediaIds.push((await call<{ mediaId: string }>(t, "product.addMedia", { productId, role: "image", sha256: await upload(t, img) })).mediaId);
        const { skuId } = await call<{ skuId: string }>(t, "product.declareSku", { productId, attributes: k.attributes, facts: k.facts, mediaIds });
        await call(t, "product.recordCost", { productId, skuId, currency: "CNY", amount: k.cny, moq: k.moq, leadTimeDays: k.days });
        if (k.evidence) await call(t, "product.attachEvidence", { productId, skuId, kind: k.evidence.kind, factKeys: k.evidence.factKeys, sha256: await upload(t, k.evidence.file) });
      }
      const pp = await get<{ contentHash: string; missing: string[] }>(t, "product.attestationPreview", { productId });
      if (pp.missing.length) throw new Error(`${productId} missing ${pp.missing.join(",")}`);
      await call(t, "product.attest", { productId, contentHash: pp.contentHash });
      if (p.pendingReview) continue;
      await call(admin, "product.review", { productId, decision: "approve" });
      count++;
    }
  }
  return count;
}

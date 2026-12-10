import http from "node:http";
import { handleAdmin, isAdminPath } from "./admin/server.js";
import { config } from "./config.js";
import { allContacts, contactByNumber } from "./contacts.js";
import { authUrl as googleAuthUrl, finishConnect, maskNumber, pendingLink as googleLink } from "./google.js";
import { MAX_KEPT } from "./groupcontext.js";
import { handleOnehubNotice } from "./onehub.js";
import { authUrl as shopeeAuthUrl, finishConnect as finishShopee, pendingLink as shopeeLink } from "./shopee.js";
import { finishConnect as finishSpotify, authUrl as spotifyAuthUrl, pendingLink as spotifyLink } from "./spotify.js";
import type { Outbox } from "./types.js";

// Friday's only public pages: what Google's sign-in needs. A home page, the privacy policy, and the address Google
// sends people back to. It listens on localhost; nginx on the server adds HTTPS in front of it.

const SUPPORT_EMAIL = "onestopautopartsindonesia@gmail.com";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="id">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { max-width: 680px; margin: 0 auto; padding: 32px 16px; font: 16px/1.6 system-ui, sans-serif; }
  h1 { font-size: 1.6rem; line-height: 1.25; }
  h2 { font-size: 1.1rem; margin-top: 2rem; }
  .who { font-size: 1.25rem; }
  .button { display: inline-block; padding: 10px 20px; border-radius: 8px; background: #1a73e8; color: #fff; text-decoration: none; font-weight: 600; }
</style>
<body>
<h1>${escapeHtml(title)}</h1>
${body}
</body>
</html>`;
}

function homePage(): string {
  const bot = escapeHtml(config.BOT_NAME);
  return page(
    bot,
    `<p>${bot} adalah asisten AI pribadi di WhatsApp untuk keluarga dan teman. ${bot} membantu menjawab pertanyaan, membuat pengingat, dan menyusun dokumen.</p>
<p>Pengguna yang sudah mendapat akses bisa menghubungkan akun Google miliknya sendiri, agar ${bot} bisa membantu dengan Calendar, Tasks, Gmail, Drive, Docs, Sheets, Slides, Forms, Contacts, dan YouTube. Akun Spotify juga bisa dihubungkan untuk membuat playlist dari selera musiknya, dan toko Shopee untuk menanyakan pesanan, pendapatan, stok, dan retur.</p>
<p><a href="/privacy">Kebijakan privasi</a></p>`,
  );
}

function privacyPage(): string {
  const bot = escapeHtml(config.BOT_NAME);
  const admin = escapeHtml(allContacts()[0]?.name ?? "pengelola");
  return page(
    `Kebijakan privasi ${bot}`,
    `<p>Berlaku sejak 1 November 2026, terakhir diperbarui 10 Desember 2026. ${bot} adalah layanan pribadi yang dikelola ${admin} untuk keluarga dan teman.</p>

<h2>Data Google yang diakses</h2>
<p>Hanya kalau kamu menghubungkan akun Google lewat /google dan menyetujui izinnya, ${bot} bisa mengakses data berikut saat kamu memintanya di chat pribadi:</p>
<ul>
  <li>Calendar: membaca dan mengubah acara.</li>
  <li>Tasks: membaca dan mengubah tugas.</li>
  <li>Gmail: membaca email, membuat draf, dan mengirim email.</li>
  <li>Drive: mencari dan membaca file, dan menyimpan file baru.</li>
  <li>Docs, Sheets, Slides, Forms: membuat dan mengubah file, dan membaca jawaban formulir.</li>
  <li>Contacts: mencari kontak.</li>
  <li>YouTube: mencari video dan melihat langganan.</li>
  <li>Alamat email akun Google, untuk menunjukkan akun mana yang terhubung.</li>
</ul>

<h2>Data Spotify yang diakses</h2>
<p>Hanya kalau kamu menghubungkan Spotify lewat /spotify, ${bot} bisa melihat artis dan lagu yang paling sering kamu putar, lagu yang kamu like, lagu yang baru kamu putar, dan playlist-mu, lalu membuat playlist pribadi atau menambah lagu ke playlist milikmu, saat kamu memintanya di chat pribadi.</p>
<p>Seleramu hanya dipakai untuk orang lain kalau kamu mengizinkan orang itu dengan /spotify bareng &lt;nama&gt;. Orang itu lalu bisa membuat playlist bareng dari seleramu dan melihat artis dan lagu favoritmu. Cabut dengan /spotify stop &lt;nama&gt;.</p>

<h2>Data Shopee yang diakses</h2>
<p>Hanya kalau kamu menghubungkan toko Shopee lewat /shopee, ${bot} bisa membaca pesanan, pendapatan dan pencairan dana, produk beserta harga dan stoknya, serta permintaan retur di toko itu, saat kamu memintanya di chat pribadi. ${bot} tidak bisa mengubah apa pun di tokomu, dan tidak meminta nama atau alamat pembeli.</p>
<p>Kirim /shopee putus untuk memutus toko, menghapus token, dan menghapus riwayat chat pribadimu di server. ${bot} lalu mengirim link untuk mencabut izinnya dari sisi Shopee juga.</p>

<h2>Data Hevy yang diakses</h2>
<p>Hanya kalau kamu menghubungkan akun Hevy lewat /hevy dengan API key milikmu, ${bot} bisa membaca dan mencatat workout, rutinitas, latihan, dan ukuran tubuh (seperti berat badan) di akun Hevy itu, saat kamu memintanya di chat pribadi. Yang kamu minta langsung disimpan, dan kamu selalu dapat ringkasan apa yang tersimpan. ${bot} tidak memakai akun Hevy-mu di grup.</p>
<p>Kalau kamu menerima ajakan workout bareng, selama sesi itu sesama anggota bisa mencatat dan melihat set yang dicatat untukmu, begitu juga anggota grup WhatsApp tempat sesi dimulai, seperti yang disebut di ajakannya. ${bot} memakai daftar latihan di Hevy-mu untuk mencocokkan nama latihan. Saat sesi selesai, catatan itu disimpan ke Hevy-mu dan kamu dapat ringkasannya.</p>

<h2>Cara data dipakai</h2>
<p>Data dipakai hanya untuk menjalankan permintaanmu. Perubahan, seperti mengirim email atau mengubah acara, dijalankan saat kamu memintanya, dan kamu langsung diberi tahu apa yang dilakukan. Email atau undangan ke alamat yang tidak kamu tulis sendiri atau cari di kontakmu baru dikirim setelah kamu membalas kode konfirmasi dari ${bot}. ${bot} tidak bekerja di grup untuk data Google.</p>
<p>${bot} tidak menjual data, tidak memakainya untuk iklan atau penilaian kredit, dan tidak memakainya untuk melatih model AI umum.</p>

<h2>Pesan di grup</h2>
<p>Di grup, ${bot} biasanya hanya membaca pesan yang memanggilnya: yang menyebut ${bot}, membalas pesannya, atau diawali "${bot},". ${admin} bisa menyalakan konteks grup per grup dengan /context on, dan ${bot} mengumumkannya di grup itu. Selama menyala, pesan lain di grup itu disimpan di server paling lama 24 jam (${MAX_KEPT} pesan terakhir), lalu ikut dikirim ke Anthropic saat ${bot} dipanggil berikutnya dan menjadi bagian riwayat chat grup itu. Foto, file, dan voice note dari pesan tersebut tidak dibuka, hanya dicatat jenisnya. /context off menghentikannya dan menghapus pesan yang belum terpakai.</p>

<h2>Pihak lain</h2>
<p>Dengan persetujuanmu, isi yang dibaca ${bot} dikirim ke Anthropic (Claude) untuk diproses, karena fitur ini tidak bisa berjalan tanpa itu. Balasan dan pesanmu terkirim lewat WhatsApp. Data tidak dibagikan ke pihak lain, kecuali diwajibkan hukum.</p>

<h2>Penyimpanan dan keamanan</h2>
<p>Token akses Google, Spotify, dan Shopee, serta API key Hevy, disimpan terenkripsi di server ${bot}, dan koneksi memakai HTTPS. API key Hevy tidak pernah dikirim ke Anthropic. Isi yang dibaca ${bot} tersimpan di riwayat chat di server yang sama, dan bisa ikut masuk ke cadangan harian.</p>
<p>${bot} juga menyimpan ingatan per chat: hal yang kamu minta untuk diingat${
      config.FRIDAY_AUTO_MEMORY
        ? `, dan hal yang awet dari obrolan (misalnya kesukaan, nama keluarga, tanggal ulang tahun) yang dicatat otomatis saat sebuah obrolan selesai. ${bot} diarahkan untuk tidak mencatat kata sandi, PIN, nomor kartu atau rekening, maupun data Google, Spotify, Shopee, atau Hevy`
        : ""
    }. Ingatan hanya dipakai di chat tempat ia dicatat (chat pribadimu, atau grup itu). Minta ${bot} melupakannya kapan saja.</p>
<p>${admin} mengelola server itu, jadi secara teknis punya jalur ke data tersebut. ${admin} tidak membaca data Google, Spotify, Shopee, atau Hevy pengguna, kecuali kamu memintanya, atau diperlukan untuk keamanan, perbaikan penyalahgunaan, atau kewajiban hukum.</p>
<p>Supaya ${admin} bisa memantau apakah ${bot} berjalan baik, server mencatat kapan tiap pesan dijawab, di chat mana, untuk siapa, berapa lama, dan apakah berhasil, beserta perkiraan biayanya, tanpa isi pesannya. Catatan ini disimpan paling lama 180 hari dan hanya bisa dilihat ${admin} di dashboard pengelola.</p>

<h2>Memutus akses dan menghapus data</h2>
<p>Kirim /spotify putus untuk memutus Spotify, mencabut semua izin playlist bareng, dan menghapus riwayat chat pribadimu di server. Cabut juga dari sisi Spotify di <a href="https://www.spotify.com/account/apps/">pengaturan akun Spotify</a>.</p>
<p>Kirim /hevy putus untuk menghapus API key Hevy dan riwayat chat pribadimu di server; buat ulang API key di pengaturan Hevy kalau mau key lama tidak berlaku.</p>
<p>Kirim /google putus ke ${bot} untuk mencabut akses, menghapus token, dan menghapus riwayat chat pribadimu di server. Kamu juga bisa mencabut akses di <a href="https://myaccount.google.com/permissions">pengaturan akun Google</a>. Salinan di cadangan terhapus saat cadangan lama dibersihkan.</p>

<h2>Kebijakan Google</h2>
<p>Penggunaan dan pemindahan informasi yang diterima dari Google API mengikuti <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, termasuk ketentuan Limited Use.</p>

<h2>Kontak</h2>
<p>Pertanyaan soal privasi: tanya langsung ke ${admin}, atau kirim email ke ${SUPPORT_EMAIL}.</p>`,
  );
}

// The link Friday sends for /google, /spotify and /shopee opens a page here first, which says whose WhatsApp number
// the account will be linked to. A link forwarded to someone else would otherwise attach their account to the sender's
// number without either of them noticing. The provider's own page comes only after a click.
type Provider = { name: string; pending: (state: string) => { number: string; what: string } | undefined; authUrl: (state: string) => string | undefined };
const PROVIDERS: Record<string, Provider> = {
  google: { name: "Google", pending: googleLink, authUrl: googleAuthUrl },
  spotify: { name: "Spotify", pending: spotifyLink, authUrl: spotifyAuthUrl },
  shopee: { name: "Shopee", pending: shopeeLink, authUrl: shopeeAuthUrl },
};
const LINK_PATH = /^\/oauth\/(google|spotify|shopee)\/(start|go)\/([\w-]{32})$/;

/** A page to show, or (with `location`) where to send the browser instead. */
type WebReply = { status: number; html: string; location?: string };

function expiredLink(provider: string): WebReply {
  return { status: 400, html: page("Link sudah tidak berlaku", `<p>Kirim /${escapeHtml(provider)} ke ${escapeHtml(config.BOT_NAME)} untuk mendapatkan link baru.</p>`) };
}

function startPage(provider: string, state: string): WebReply {
  const { name, pending } = PROVIDERS[provider];
  const link = pending(state);
  if (!link) return expiredLink(provider);
  const bot = escapeHtml(config.BOT_NAME);
  const contact = contactByNumber(link.number);
  const who = `<strong>${escapeHtml(maskNumber(link.number))}</strong>${contact ? ` (${escapeHtml(contact.name)})` : ""}`;
  return {
    status: 200,
    html: page(
      `Hubungkan ${link.what}`,
      `<p>${escapeHtml(link.what)} yang kamu pilih di langkah berikutnya akan dihubungkan ke ${bot} untuk nomor WhatsApp ini:</p>
<p class="who">${who}</p>
<p><strong>Kalau ini bukan nomormu, tutup halaman ini.</strong> Link ini dibuat untuk orang yang memintanya di WhatsApp. Kalau kamu menerimanya dari orang lain, akunmu akan bisa dipakai lewat nomor mereka.</p>
<p><a class="button" href="/oauth/${provider}/go/${state}">Lanjut ke ${escapeHtml(name)}</a></p>`,
    ),
  };
}

export async function handleWeb(method: string, url: string, outbox: Outbox): Promise<WebReply> {
  const { pathname, searchParams } = new URL(url, "http://localhost");
  if (method !== "GET" && method !== "HEAD") return { status: 405, html: page("Tidak didukung", "") };
  if (pathname === "/") return { status: 200, html: homePage() };
  if (pathname === "/privacy") return { status: 200, html: privacyPage() };
  const link = LINK_PATH.exec(pathname);
  if (link?.[2] === "start") return startPage(link[1], link[3]);
  if (link?.[2] === "go") {
    const target = PROVIDERS[link[1]].authUrl(link[3]);
    if (!target) return expiredLink(link[1]);
    return { status: 303, location: target, html: page("Lanjut", `<p><a href="${escapeHtml(target)}">Lanjut ke ${escapeHtml(PROVIDERS[link[1]].name)}</a></p>`) };
  }
  if (pathname === "/oauth/google/callback") {
    const result = await finishConnect(searchParams.get("state") ?? "", searchParams.get("code") ?? undefined, outbox);
    return { status: result.ok ? 200 : 400, html: page(result.title, `<p>${escapeHtml(result.text)}</p>`) };
  }
  if (pathname === "/oauth/spotify/callback") {
    const result = await finishSpotify(searchParams.get("state") ?? "", searchParams.get("code") ?? undefined, outbox);
    return { status: result.ok ? 200 : 400, html: page(result.title, `<p>${escapeHtml(result.text)}</p>`) };
  }
  if (pathname.startsWith("/oauth/shopee/callback/")) {
    const query = Object.fromEntries(["code", "shop_id", "main_account_id"].map((name) => [name, searchParams.get(name) ?? undefined]));
    const result = await finishShopee(pathname.slice("/oauth/shopee/callback/".length), query, outbox);
    return { status: result.ok ? 200 : 400, html: page(result.title, `<p>${escapeHtml(result.text)}</p>`) };
  }
  if (pathname === "/oauth/shopee/putus") {
    return { status: 200, html: page("Akses Shopee dicabut", `<p>${escapeHtml(config.BOT_NAME)} tidak bisa lagi membaca tokomu. Kamu bisa menutup halaman ini.</p>`) };
  }
  return { status: 404, html: page("Halaman tidak ditemukan", "") };
}

export function startWeb(outbox: Outbox): http.Server {
  // Whatever a handler throws (a request aborted mid-body, a response that can't be written) is logged and answered
  // with a 500 if nothing was sent yet: an unhandled rejection would stop Friday, chats and all.
  const guard = (res: http.ServerResponse, work: Promise<void>) =>
    work.catch((err: unknown) => {
      console.error("Web request failed:", err instanceof Error ? err.message : "unknown error");
      try {
        if (res.headersSent) throw err;
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
        res.end("Terjadi kesalahan.");
      } catch {
        res.destroy();
      }
    });

  const server = http.createServer((req, res) => {
    // The dashboard answers everything under /admin itself: its methods, headers, cookies and errors.
    if (isAdminPath(URL.parse(req.url ?? "/", "http://localhost")?.pathname ?? "")) {
      void guard(res, handleAdmin(req, res, outbox));
      return;
    }
    if (URL.parse(req.url ?? "/", "http://localhost")?.pathname === "/onehub/notice") {
      void guard(res, handleOnehubNotice(req, res, outbox));
      return;
    }
    const answer = handleWeb(req.method ?? "GET", req.url ?? "/", outbox)
      .catch((err) => {
        console.error("Web request failed:", err instanceof Error ? err.message : "unknown error");
        return { status: 500, html: page("Terjadi kesalahan", "<p>Coba lagi sebentar lagi.</p>") };
      })
      .then(({ status, html, location }: WebReply) => {
        res.writeHead(status, {
          ...(location && { Location: location }),
          "Content-Type": "text/html; charset=utf-8",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(req.method === "HEAD" ? undefined : html);
      });
    void guard(res, answer);
  });
  server.listen(config.WEB_PORT, "127.0.0.1", () => console.log(`Web pages on 127.0.0.1:${config.WEB_PORT}`));
  server.unref();
  return server;
}

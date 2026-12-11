<p align="center">
  <img src="build/icon.png" width="128" height="128" alt="Ikona AssetVault">
</p>

<h1 align="center">AssetVault</h1>

<p align="center">
  Assety gry na Dysku Google, z podglądem i prosto w Eksploratorze Windows.<br>
  Modele 3D, tekstury, dźwięki i grafiki całego zespołu w jednym miejscu, bez własnego serwera.
</p>

<p align="center">
  <a href="https://github.com/solirty/assetvault/releases/latest"><img src="https://img.shields.io/github/v/release/solirty/assetvault?label=wydanie" alt="Najnowsze wydanie"></a>
  <a href="https://github.com/solirty/assetvault/releases"><img src="https://img.shields.io/github/downloads/solirty/assetvault/total?label=pobrania" alt="Pobrania"></a>
  <img src="https://img.shields.io/badge/platforma-Windows%2010%20%7C%2011-0078D4" alt="Platforma: Windows 10 i 11">
</p>

<p align="center">
  <a href="#instalacja">Instalacja</a> ·
  <a href="#pierwsze-uruchomienie">Pierwsze uruchomienie</a> ·
  <a href="#funkcje">Funkcje</a> ·
  <a href="#projekty-w-eksploratorze">Eksplorator</a> ·
  <a href="#budowanie-ze-źródeł">Budowanie ze źródeł</a>
</p>

## O aplikacji

Zespół robiący grę szybko zbiera setki modeli, tekstur i dźwięków, a Dysk Google nie pokaże ani
modelu 3D, ani kształtu fali dźwięku. AssetVault zakłada na Twoim Dysku projekty z gotowymi
folderami, udostępnia je zespołowi i otwiera każdy asset w podglądzie: modele z teksturami
i animacjami, dźwięki, grafiki. Projekt możesz też zmapować w Eksploratorze Windows jak OneDrive
i pracować na plikach w Blenderze czy silniku gry, a zapisane zmiany same trafiają na Dysk.

Aplikacja nie ma własnego serwera. Loguje się Twoim kontem Google i łączy bezpośrednio z API Dysku,
a pliki zajmują miejsce z Twojego planu Google One. Nic dodatkowo nie płacisz: API Dysku jest
bezpłatne, a projekt Google Cloud potrzebny do logowania nie wymaga konta rozliczeniowego.

## Instalacja

Pobierz najnowszą wersję ze [strony wydań](https://github.com/solirty/assetvault/releases/latest).

| Plik | Opis |
| --- | --- |
| `AssetVault-Setup-<wersja>.exe` | Instalator. Nie wymaga uprawnień administratora, pozwala wybrać folder, tworzy skróty na pulpicie i w menu Start. Aktualizuje się sam. |

Zainstalowana aplikacja sprawdza aktualizacje przy starcie i co 4 godziny, pobiera nową wersję
w tle i instaluje ją przy zamknięciu albo od razu po kliknięciu **Uruchom ponownie**. Możesz też
sprawdzić ręcznie w **Ustawieniach**.

> [!NOTE]
> Instalator nie jest podpisany certyfikatem, więc przy pierwszym uruchomieniu Windows SmartScreen
> może pokazać „System Windows ochronił ten komputer”. Kliknij **Więcej informacji**, a potem
> **Uruchom mimo to**. Aktualizacje instalują się już bez tego pytania.

Odinstalujesz aplikację w Ustawieniach Windows → Aplikacje. Ustawienia i zapisana sesja zostają
wtedy w `%APPDATA%\AssetVault`.

## Pierwsze uruchomienie

Do logowania potrzebny jest klient OAuth z własnego projektu Google Cloud. Zakładasz go raz,
bezpłatnie, i ten sam klient wystarcza dla całego zespołu.

1. Utwórz projekt w [konsoli Google Cloud](https://console.cloud.google.com/projectcreate). Konto
   rozliczeniowe nie jest potrzebne.
2. Włącz w nim [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com).
3. Ustaw ekran zgody w [Google Auth Platform → Branding](https://console.cloud.google.com/auth/branding):
   nazwa aplikacji, Twój e-mail, odbiorcy **Zewnętrzni**. W zakładce **Odbiorcy** kliknij
   **Opublikuj aplikację**, inaczej Google wyloguje Cię po 7 dniach.
4. Utwórz klienta w [Klienci → Utwórz klienta](https://console.cloud.google.com/auth/clients), typ
   **Aplikacja komputerowa**, i wklej jego identyfikator oraz tajny klucz w AssetVault.
5. Zaloguj się i na ekranie zgody zaznacz dostęp do Dysku Google.

Przy logowaniu Google pokaże ostrzeżenie „Google nie zweryfikował tej aplikacji”: kliknij
**Zaawansowane** i przejdź dalej. Weryfikacja nie jest potrzebna do własnego użytku, ale
niezweryfikowanej aplikacji może używać najwyżej 100 kont.

> [!TIP]
> **Praca w zespole.** Utwórz projekt i kliknij **Udostępnij**. Zaproszone osoby instalują AssetVault,
> wpisują te same dane klienta (przekaż je prywatnie) i logują się swoim kontem. Projekt zobaczą
> w sekcji Projekty. Jeśli aplikacja w Google Cloud jest w trybie testowym, dopisz ich adresy jako
> użytkowników testowych.

## Funkcje

### Obsługiwane formaty

| Rodzaj | Formaty |
| --- | --- |
| Modele 3D | GLB, glTF (także Draco i KTX2), FBX, OBJ + MTL, STL, PLY, DAE (Collada), 3MF |
| Grafiki | PNG, JPG, WebP, GIF, BMP, SVG, TGA, DDS |
| Dźwięki | WAV, MP3, OGG, FLAC, M4A, AAC, Opus |
| Pliki Google | Dokumenty, Arkusze, Prezentacje i Rysunki pobierają się jako `.docx`, `.xlsx`, `.pptx` i `.png` |

### Projekty i zespół

- **Projekty.** Jednym kliknięciem powstaje folder z podfolderami Modele, Animacje, Tekstury, Dźwięki,
  Muzyka, Grafika i Dokumenty.
- **Udostępnianie.** Zapraszasz osoby jako edytorów albo przeglądających, prosto z aplikacji.
- **Cały Dysk.** Mój dysk, pliki udostępnione i dyski współdzielone: wysyłanie plików i folderów
  (także przeciąganiem na okno), pobieranie, nowe foldery, kosz.

### Podgląd

- **Modele 3D** z teksturami, animacjami, siatką i statystykami. Gdy model wskazuje teksturę z dysku
  autora (`C:\Users\...`), AssetVault szuka jej po nazwie w projekcie.
- **Dźwięki** z kształtem fali, widmem na żywo, zapętlaniem i głośnością.
- **Grafiki** z powiększeniem, szachownicą pod przezroczystością i wymiarami w pikselach.
- **Miniatury modeli** na liście plików. Zapisują się na Dysku, więc widzi je cały zespół, także
  na drive.google.com.
- **Przeciąganie do silnika.** Model z teksturami przeciągasz z podglądu do Unity, Unreala, Godota,
  Blendera albo Eksploratora.

### Transfery

- **Szybkie wysyłanie małych plików.** Pliki do 5 MB idą jednym zapytaniem, do 8 naraz, a kolejka
  sama zwalnia, gdy Google zgłasza limit. Większe pliki wysyłają się kawałkami i wznawiają po
  zerwaniu połączenia.
- **Menedżer transferów** z postępem, prędkością i czasem do końca. Folder to jeden wiersz z własnym
  postępem, który rozwija się do listy plików. Wstrzymywanie, przerywanie, ponawianie nieudanych.
- **Wersje zamiast duplikatów.** Plik o tej samej nazwie co istniejący staje się jego nową wersją;
  Dysk przechowuje poprzednie. Pobieranie nigdy nie nadpisuje lokalnych plików (`plik (1).ext`).
- **Kosz.** Usunięte pliki trafiają do kosza Dysku i przez 30 dni można je przywrócić.

## Projekty w Eksploratorze

Przycisk **Pokaż w Eksploratorze** wstawia projekt do `C:\Users\<Ty>\AssetVault` tak, jak OneDrive
pokazuje swoje pliki. AssetVault pojawia się też w panelu nawigacji Eksploratora. Inne miejsce,
np. dysk D:, wybierzesz w **Ustawieniach** (musi to być dysk NTFS, poza folderem synchronizowanym
przez inny program).

- **Zaślepki.** Pliki mają prawdziwe nazwy i rozmiary, ale nie zajmują miejsca, dopóki ich nie
  otworzysz. **Zwolnij miejsce** w menu pliku znów robi z niego zaślepkę, a **Zawsze przechowuj na
  tym urządzeniu** pobiera go na stałe.
- **Zapis wraca na Dysk.** Gdy program skończy zapis i minie kilka sekund bez zmian, nowy plik trafia
  na Dysk, a zmieniony staje się nową wersją. Dodany folder wysyła się w całości od razu, więc
  menedżer transferów od początku zna wszystkie pliki i czas do końca.
- **Konflikty.** Jeśli ktoś zmienił plik na Dysku, zanim Twoja wersja poszła, zostają obie: Twoja
  jako `plik (konflikt <Ty> <data>).ext`. Windows pokaże powiadomienie.
- **Zmiana nazwy, przeniesienie i usunięcie** dzieją się też na Dysku, z zachowaniem historii wersji.
  Usunięte pliki idą do kosza Dysku. Odłączenie projektu nigdy niczego z Dysku nie usuwa.
- **Pliki pomocnicze** zostają na komputerze: `*.blend1`, `*.blend@`, `~$*`, `*.tmp`, `.~lock.*`,
  `Thumbs.db`, `desktop.ini`.
- **Przeglądający** mają pliki tylko do odczytu; to, co zapiszą, zostaje u nich.
- **Zmiany na Dysku** AssetVault sprawdza co minutę. Dopóki jakiś projekt jest zmapowany, zamknięcie
  okna chowa aplikację do zasobnika, bo bez niej pliki się nie pobierają. W Ustawieniach włączysz
  **Uruchamiaj razem z Windows**.

Działa to na mechanizmie plików w chmurze Windows (Cloud Files API, tym samym co OneDrive).
Obsługuje go mały program `av-cloud.exe` (Rust, [`native/av-cloud`](native/av-cloud)), który
AssetVault uruchamia w tle.

## Dane i prywatność

AssetVault łączy się tylko z Google (logowanie i API Dysku) oraz z wydaniami tego repozytorium na
GitHubie, sprawdzając aktualizacje. Pliki nie przechodzą przez żaden inny serwer.

| Dane | Miejsce |
| --- | --- |
| Ustawienia i dane klienta OAuth | `%APPDATA%\AssetVault\config.json` |
| Sesja Google (token odświeżania) | `%APPDATA%\AssetVault`, zaszyfrowana systemowo (DPAPI) |
| Pobrane podglądy (do ok. 5 GB, najstarsze znikają same) | `%APPDATA%\AssetVault\cache` |
| Zmapowane projekty | `C:\Users\<Ty>\AssetVault` albo folder wybrany w Ustawieniach |

- Tajny klucz klienta typu „Aplikacja komputerowa” Google traktuje jako niepoufny: dostęp do danych
  daje dopiero zalogowanie kontem Google.
- Aplikacja prosi o pełny dostęp do Dysku (`drive`), bo ma przeglądać i wysyłać Twoje istniejące
  pliki, oraz o adres e-mail.
- Okno działa w piaskownicy (`contextIsolation`, `sandbox`, bez Node.js na stronie), z polityką CSP
  i blokadą nawigacji. Modele nie pobierają niczego z internetu: adres tekstury spoza Dysku zamienia
  się w nazwę pliku, której AssetVault szuka w projekcie.
- Nazwy plików z Dysku są oczyszczane, więc nic nie trafi poza wybrany folder.

## Budowanie ze źródeł

**Wymagania:** Windows 10 lub 11, [Node.js](https://nodejs.org/) 22 lub nowszy, a do pomocnika
Eksploratora [Rust](https://rustup.rs/) (wersję GNU wybiera sam `rust-toolchain.toml`, więc Visual
Studio nie jest potrzebne).

```powershell
git clone https://github.com/solirty/assetvault.git
cd assetvault
npm install
```

| Polecenie | Opis |
| --- | --- |
| `npm run dev` | Vite z przeładowaniem na żywo i Electron. |
| `npm run build` | Sprawdza typy i buduje interfejs (`dist/`) oraz proces główny (`dist-electron/`). |
| `npm run native` | Buduje pomocnik `av-cloud.exe`. |
| `npm test` | Testy na atrapie API Dysku Google; na Windows po `npm run native` także Eksplorator. |
| `npm run dist` | Instalator do użytku u siebie w `release/`. |
| `npm run release` | Buduje, sprawdza i publikuje wydanie na GitHubie (niżej). |
| `npm run icon` | Rysuje ikonę `build/icon.png`. |

Przy `npm run dist` można wbudować klienta OAuth, żeby instalujący tylko się logowali: zmienne
`ASSETVAULT_CLIENT_ID` i `ASSETVAULT_CLIENT_SECRET` albo plik `oauth-client.json` (ignorowany przez
git; `node scripts/build-electron.mjs --save-client` tworzy go z ustawień aplikacji). Taki
instalator przekazuj tylko zaufanym osobom.

### Technologie

[Electron](https://www.electronjs.org/), [React](https://react.dev/), [Three.js](https://threejs.org/),
[Vite](https://vite.dev/), [electron-builder](https://www.electron.build/) i
[electron-updater](https://www.electron.build/auto-update), interfejs na design systemie
[Astryx](AGENTS.md). Pomocnik Eksploratora w [Rust](https://www.rust-lang.org/) z
[windows-rs](https://github.com/microsoft/windows-rs).

### Struktura

| Ścieżka | Zawartość |
| --- | --- |
| `electron/main.ts` | proces główny: okno, polecenia dla interfejsu, zasobnik |
| `electron/auth.ts` | logowanie Google (OAuth z PKCE, przekierowanie na 127.0.0.1), odświeżanie tokenów |
| `electron/drive.ts` | API Dysku: miejsca, listowanie, foldery, kosz, projekty, udostępnianie, miniatury |
| `electron/assets.ts` | protokół `avfile://`: pliki do podglądu, pamięć podręczna, szukanie zgubionych tekstur |
| `electron/transfers.ts` | wysyłanie i pobieranie: kolejki, wznawianie, wstrzymywanie, foldery jako grupy |
| `electron/cloud.ts` | projekty w Eksploratorze: synchronizacja zaślepek z Dyskiem |
| `electron/updates.ts` | automatyczne aktualizacje z GitHub Releases |
| `native/av-cloud` | pomocnik w Rust do Cloud Files API Windows |
| `src/pages`, `src/components` | ekrany, menedżer transferów, ustawienia, udostępnianie |
| `src/viewers` | podgląd modeli (three.js), dźwięków i grafik, miniatury |
| `public/decoders` | dekodery Draco i Basis (KTX2) z licencjami |
| `scripts` | budowanie, wydanie i sprawdzanie wydania |
| `test` | testy i atrapa API Dysku Google |

## Wydawanie

Wydania buduje i publikuje skrypt [`scripts/release.mjs`](scripts/release.mjs) (potrzebne
[GitHub CLI](https://cli.github.com/) zalogowane na koncie z dostępem do repozytorium):

```powershell
npm version patch   # albo minor / major
git push --follow-tags
npm run release
```

Skrypt buduje aplikację **bez** wbudowanego klienta OAuth i dwa razy sprawdza ją
([`scripts/check-release.mjs`](scripts/check-release.mjs)): spakowaną aplikację i rozpakowany
instalator. Szuka sekretów i tokenów Google i GitHuba, kluczy prywatnych oraz wartości z Twojego
komputera (klienta OAuth z ustawień, e-maila z gita, ścieżki folderu użytkownika). Wydanie
z instalatorem i manifestem `latest.yml` trafia na GitHuba dopiero, gdy obie kontrole są czyste.
`npm run release -- --dry` tylko buduje i sprawdza.

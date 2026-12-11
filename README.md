# AssetVault

Aplikacja desktopowa (Windows, macOS, Linux) do trzymania assetów gry na Dysku Google:

- **Projekty**: jednym kliknięciem tworzysz folder projektu z podfolderami Modele, Animacje, Tekstury,
  Dźwięki, Muzyka, Grafika i Dokumenty, a potem udostępniasz go zespołowi (edytor albo przeglądający).
- **Podgląd modeli 3D** (GLB, glTF, FBX, OBJ+MTL, STL, PLY, DAE, 3MF) z teksturami, animacjami,
  siatką i statystykami. Gdy model wskazuje teksturę z dysku autora (`C:\Users\...`), AssetVault
  szuka jej po nazwie w projekcie.
- **Odtwarzacz dźwięków** z kształtem fali, widmem na żywo, zapętlaniem i głośnością.
- **Podgląd grafik** (PNG, JPG, WebP, GIF, BMP, SVG, TGA, DDS) z powiększeniem, szachownicą pod
  przezroczystością i wymiarami w pikselach.
- **Miniatury modeli** widoczne na liście plików; zapisują się też na Dysku, więc cały zespół (i sam
  drive.google.com) je widzi.
- **Przeciąganie do silnika**: model z teksturami przeciągasz z okna podglądu prosto do Unity, Unreala,
  Godota, Blendera albo Eksploratora.
- Przeglądanie Mojego dysku, plików udostępnionych i dysków współdzielonych, wysyłanie plików i całych
  folderów (także przeciąganiem na okno), pobieranie, tworzenie folderów i przenoszenie do kosza.

Aplikacja nie ma własnego serwera. Loguje się Twoim kontem Google i łączy bezpośrednio z API Dysku
Google, a pliki zajmują miejsce z Twojego planu Google One. Nic dodatkowo nie płacisz: API Dysku jest
bezpłatne, a projekt Google Cloud potrzebny do logowania nie wymaga konta rozliczeniowego.

## Instalacja

Pobierz `AssetVault-Setup-<wersja>.exe` z [wydań na GitHubie](https://github.com/solirty/assetvault/releases/latest)
i uruchom go. Instalator nie wymaga uprawnień administratora, pozwala
wybrać folder i tworzy skróty na pulpicie i w menu Start. Odinstalujesz aplikację w Ustawieniach
Windows → Aplikacje; ustawienia i zapisana sesja zostają wtedy w `%APPDATA%\AssetVault`.

Instalator nie jest podpisany certyfikatem (to płatna usługa), więc Windows SmartScreen może pokazać
„System Windows ochronił ten komputer”. Kliknij „Więcej informacji”, a potem „Uruchom mimo to”.

Aplikacja sama się aktualizuje: przy starcie i co 4 godziny sprawdza wydania na GitHubie, pobiera
nową wersję w tle i pokazuje „Nowa wersja jest gotowa”. Instaluje się ona po kliknięciu „Uruchom
ponownie” albo przy następnym zamknięciu aplikacji.

## Jak działa

- **Wysyłanie folderu** odtwarza jego strukturę na Dysku. Foldery, które już tam są, zostają użyte
  ponownie.
- **Plik o tej samej nazwie** co istniejący w folderze docelowym staje się jego nową wersją. Dysk
  przechowuje poprzednie wersje (Zarządzaj wersjami na drive.google.com).
- **Kilka plików naraz:** wysyłanie i pobieranie idą po 4 pliki jednocześnie (z aplikacji i z
  Eksploratora razem), reszta czeka w kolejce. Pasek transferów pokazuje, ile plików zostało do
  wysłania i do pobrania, ile danych już przeszło i ile to jeszcze potrwa (liczone z prędkości z
  ostatnich kilkunastu sekund). To samo widać po najechaniu na ikonę AssetVault obok zegara.
- **Pobieranie** nigdy nie nadpisuje lokalnych plików: dostają nazwę `plik (1).ext`.
- **Pliki Google** (Dokumenty, Arkusze, Prezentacje, Rysunki) pobierają się jako `.docx`, `.xlsx`,
  `.pptx` i `.png`. Formularze i podobne pliki, których nie da się wyeksportować, są pomijane, tak samo
  jak skróty wewnątrz pobieranych folderów.
- **Usuwanie** przenosi do kosza Dysku Google; przez 30 dni można przywrócić pliki na drive.google.com.
- **Projekt** to zwykły folder w Twoim Moim dysku z niewidoczną etykietą (`properties`), po której
  AssetVault go rozpoznaje, także u osób, którym go udostępniłeś. Dyski współdzielone wymagają płatnego
  Google Workspace, więc projekty z nich nie korzystają.
- **Miejsce na Dysku**: plik zajmuje miejsce u osoby, która go wysłała. Jeśli zespół jest w Twojej
  grupie rodzinnej Google One, wszyscy korzystają ze wspólnych 5 TB.
- **Otwieranie** w podglądzie pobiera plik (i jego tekstury) do pamięci podręcznej
  `%APPDATA%\AssetVault\cache`, która trzyma najwyżej około 5 GB i sama usuwa najstarsze pliki.
  Zmieniony na Dysku plik pobiera się ponownie.

## Projekty w Eksploratorze (Windows)

Przycisk **Pokaż w Eksploratorze** w projekcie wstawia go do `C:\Users\<Ty>\AssetVault` tak, jak
OneDrive pokazuje swoje pliki. AssetVault pojawia się też w panelu nawigacji Eksploratora.

Inne miejsce (np. dysk D:) wybierzesz w menu konta: **Miejsce projektów w Eksploratorze…**. Powstaje
tam folder `AssetVault` i trafiają do niego wszystkie zmapowane projekty. Pobrane wcześniej pliki
zwalniają miejsce i pobierają się ponownie przy otwarciu. Pliki spoza Dysku zostają w starym miejscu.
Dysk musi być NTFS (nie FAT, exFAT ani dysk sieciowy), a folder nie może leżeć w folderze
synchronizowanym przez inny program, np. OneDrive.

- Pliki są **zaślepkami**: mają prawdziwe nazwy i rozmiary, ale nie zajmują miejsca na dysku. Gdy
  program (Blender, silnik gry, Eksplorator) otworzy plik, AssetVault pobiera go z Dysku i od tej
  pory plik zajmuje swój rozmiar. **Zwolnij miejsce** w menu pliku znów robi z niego zaślepkę,
  a **Zawsze przechowuj na tym urządzeniu** pobiera go na stałe.
- **Zapisane i dodane pliki same trafiają na Dysk**: gdy program skończy zapis (zamknie plik)
  i minie kilka sekund bez zmian. Nowy plik lub folder staje się nowym plikiem na Dysku, zmieniony
  plik jego nową wersją (Dysk trzyma poprzednie wersje). Działa też zapis „przez kopię”, jak
  w Blenderze. Postęp widać na pasku transferów.
- **Konflikt**: jeśli ktoś zmienił plik na Dysku, zanim Twoja wersja została wysłana, zostają obie.
  Wersja z Dysku ma dawną nazwę, Twoja trafia na Dysk jako `plik (konflikt <Ty> <data>).ext`;
  Windows pokaże powiadomienie.
- **Pliki pomocnicze** zostają tylko na Twoim komputerze: `*.blend1`, `*.blend2`… i `*.blend@`
  (kopie Blendera), `~$*`, `*.tmp`, `.~lock.*`, `Thumbs.db`, `desktop.ini`, `.DS_Store`.
- Osoby z rolą **Przeglądający** mają pliki „Tylko do odczytu”; to, co zapiszą w folderze, zostaje
  u nich i nie trafia na Dysk.
- **Zmiana nazwy i przeniesienie** pliku lub folderu w projekcie dzieje się też na Dysku (to ten sam
  plik, z historią wersji). Przeniesienie do innego zmapowanego projektu przenosi go tam na Dysku.
  Przeniesienie **poza projekty** zabiera plik z projektu: Windows najpierw pobiera go w całości, więc
  w nowym miejscu masz pełną kopię, a na Dysku plik trafia do kosza. Zmiana nazwy folderu projektu
  zmienia tylko jego nazwę u Ciebie. Zapis „przez zmianę nazwy” (`.blend1`, pliki tymczasowe) nie
  zmienia nazw na Dysku.
- **Usunięcie** pliku lub folderu przenosi go do **kosza Dysku**, skąd przez 30 dni można go
  przywrócić (Eksplorator pokazuje, że trafia do kosza online). AssetVault czeka chwilę, bo niektóre
  programy zapisują plik przez usunięcie i ponowne utworzenie; wtedy na Dysk trafia nowa wersja.
  Jeśli ktoś zmienił plik na Dysku, zanim go usunąłeś, plik nie trafia do kosza, tylko wraca do
  folderu w nowej wersji. Usunięcie całego folderu projektu tylko odłącza projekt; na Dysku nic się
  nie zmienia. Odłączenie projektu też nigdy nie usuwa niczego z Dysku.
- Zmiany na Dysku (nowe, zmienione, przeniesione i usunięte pliki) AssetVault sprawdza co minutę.
  Usuwa tylko to, co sam utworzył, i nigdy pliku z niewysłanymi zmianami. Otwarty w programie plik,
  który zmienił się na Dysku, odświeża się, gdy go zamkniesz.
- Pliki pobierają się tylko wtedy, gdy AssetVault działa. Dopóki jakiś projekt jest zmapowany,
  zamknięcie okna chowa aplikację do zasobnika (obok zegara). Tam jest **Zakończ AssetVault** i opcja
  **Uruchamiaj razem z Windows**.
- **Odłącz z Eksploratora** najpierw wysyła ostatnie zmiany, potem usuwa zaślepki i pobrane kopie;
  pliki na Dysku zostają bez zmian. Pliki, które nie trafiły na Dysk (pomocnicze albo u
  przeglądającego), zostają w folderze. Wylogowanie odłącza wszystkie projekty.
- Dokumenty Google nie mają pliku do pobrania, więc ich tu nie ma.

Działa to na mechanizmie plików w chmurze Windows (Cloud Files API, ten sam co w OneDrive). Obsługuje
go mały program `av-cloud.exe` (Rust, `native/av-cloud`), który AssetVault uruchamia w tle.

## Konfiguracja (jednorazowo, bezpłatnie)

1. Utwórz projekt w [konsoli Google Cloud](https://console.cloud.google.com/projectcreate). Konto
   rozliczeniowe nie jest potrzebne.
2. Włącz w nim [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com).
3. Ekran zgody OAuth: [Google Auth Platform → Branding](https://console.cloud.google.com/auth/branding),
   wpisz nazwę aplikacji i swój e-mail, odbiorcy **Zewnętrzni**. W zakładce **Odbiorcy** kliknij
   **Opublikuj aplikację**. Bez tego Google wylogowuje po 7 dniach. Weryfikacja przez Google nie jest
   potrzebna do własnego użytku; przy logowaniu zobaczysz ostrzeżenie „Google nie zweryfikował tej
   aplikacji”, kliknij „Zaawansowane” i przejdź dalej. Niezweryfikowanej aplikacji może używać
   najwyżej 100 kont.
4. Klient OAuth: [Klienci → Utwórz klienta](https://console.cloud.google.com/auth/clients),
   typ **Aplikacja komputerowa**. Skopiuj identyfikator klienta i tajny klucz do AssetVault przy pierwszym
   uruchomieniu.
5. Przy logowaniu zaznacz na ekranie zgody dostęp do Dysku Google.

Praca z innymi: utwórz projekt i kliknij **Udostępnij**. Zaproszone osoby instalują AssetVault, mogą
użyć tego samego klienta OAuth (przekaż im identyfikator i sekret), a projekt zobaczą w sekcji
Projekty. Jeśli aplikacja w Google Cloud jest w trybie testowym, dodaj ich adresy jako użytkowników
testowych; po opublikowaniu nie trzeba.

## Bezpieczeństwo

- Token odświeżania sesji Google jest zaszyfrowany systemowo (`safeStorage` Electrona: DPAPI na
  Windows, Pęk kluczy macOS, libsecret w Linuksie) i nigdy nie leży w pliku jawnym tekstem.
- `config.json` w folderze danych aplikacji zawiera identyfikator i sekret klienta OAuth typu
  „Aplikacja komputerowa”. Google traktuje taki sekret jako niepoufny; dostęp do danych daje dopiero
  logowanie kontem Google.
- Aplikacja prosi o pełny dostęp do Dysku (`drive`), bo ma przeglądać i wysyłać Twoje istniejące
  pliki, oraz o adres e-mail. Ten dostęp ma tylko aplikacja na Twoim komputerze; nie ma serwera,
  przez który przechodziłyby pliki.
- Okno działa w piaskownicy (`contextIsolation`, `sandbox`, bez Node.js na stronie), z polityką CSP
  i blokadą nawigacji. Strona rozmawia z procesem głównym tylko przez wąski most w `preload.ts`.
- Modele nie pobierają niczego z internetu: adres tekstury spoza Dysku zamienia się w samą nazwę
  pliku, której AssetVault szuka w projekcie. Pliki trafiają na stronę przez protokół `avfile://`
  obsługiwany w procesie głównym.
- Pobierane pliki nigdy nie nadpisują istniejących: dostają nazwę `plik (1).ext`. Nazwy obiektów są
  oczyszczane, więc plik z Dysku nie trafi poza wybrany folder.

## Rozwój

Wymagania: Node.js 22+. Do zbudowania `av-cloud.exe` (projekty w Eksploratorze) potrzebny jest Rust
(`rustup`); wersję GNU wybiera sam `native/av-cloud/rust-toolchain.toml`, więc Visual Studio nie jest
potrzebne.

```powershell
npm install
```

Tryb deweloperski (Vite z przeładowaniem na żywo i Electron):

```powershell
npm run dev
```

Pomocnik `av-cloud.exe` (`npm run dist` buduje go sam):

```powershell
npm run native
```

Testy (logowanie, transfery, projekty, udostępnianie, miniatury i pamięć podręczna na atrapie API
Dysku Google; na Windows po `npm run native` także projekty w Eksploratorze):

```powershell
npm test
```

Instalator do użytku u siebie (Windows: `release/AssetVault-Setup-<wersja>.exe`):

```powershell
npm run dist
```

Przy `npm run dist` można wbudować klienta OAuth, żeby instalujący tylko się logowali: zmienne
`ASSETVAULT_CLIENT_ID` i `ASSETVAULT_CLIENT_SECRET` albo plik `oauth-client.json` (ignorowany przez
git; `node scripts/build-electron.mjs --save-client` tworzy go z ustawień aplikacji). Taki
instalator przekazuj tylko zaufanym osobom.

Wydanie publiczne: podnieś `version` w `package.json` i uruchom `npm run release` (potrzebne `gh`
zalogowane na GitHubie). Skrypt buduje aplikację bez klienta OAuth, sprawdza dwa razy
(`scripts/check-release.mjs`: spakowaną aplikację i rozpakowany instalator), czy nie ma w niej
sekretów, tokenów, adresów e-mail ani ścieżek z tego komputera, i dopiero wtedy publikuje wydanie,
z którego aplikacje się aktualizują. `npm run release -- --dry` tylko buduje i sprawdza.

Ikonę rysuje skrypt `scripts/make-icon.mjs` (`npm run icon` zapisuje `build/icon.png`).

## Struktura

| Ścieżka | Zawartość |
| --- | --- |
| `electron/main.ts` | proces główny: okno, polecenia dla interfejsu, okna wyboru plików |
| `electron/auth.ts` | logowanie Google (OAuth z PKCE, przekierowanie na 127.0.0.1), odświeżanie tokenów |
| `electron/drive.ts` | API Dysku Google: miejsca, limit, listowanie, foldery, kosz, projekty, udostępnianie, miniatury |
| `electron/assets.ts` | protokół `avfile://`: pliki do podglądu, pamięć podręczna, szukanie zgubionych tekstur |
| `electron/transfers.ts` | wysyłanie (małe pliki do 5 MB jednym zapytaniem multipart w szerszej kolejce, która zwalnia przy limitach Google; większe przez resumable upload ze wznawianiem po błędach sieci; wersje plików) i pobieranie z postępem i eksportem plików Google |
| `electron/cloud.ts` | projekty w Eksploratorze: synchronizacja zaślepek z Dyskiem, pobieranie na żądanie |
| `native/av-cloud` | pomocnik w Rust do Cloud Files API Windows (rejestracja folderu, zaślepki, przekazywanie danych) |
| `electron/updates.ts` | automatyczne aktualizacje z GitHub Releases (electron-updater) |
| `scripts/release.mjs`, `scripts/check-release.mjs` | wydanie na GitHubie i sprawdzenie, czy nie zawiera sekretów |
| `electron/preload.ts` | most między stroną a procesem głównym |
| `src/pages` | ekrany: konfiguracja, logowanie, przeglądarka plików |
| `src/components` | panel projektów i miejsc, podgląd, udostępnianie, miniatury, pasek transferów |
| `src/viewers` | przeglądarka modeli (three.js), odtwarzacz dźwięków, podgląd grafik, miniatury |
| `public/decoders` | dekodery Draco i Basis (KTX2) dla skompresowanych modeli glTF, z licencjami |
| `test` | testy i atrapa API Dysku Google |

Interfejs korzysta z design systemu [Astryx](AGENTS.md).

# Схема базы ATDB

Справочник описывает схему SQLite, которую использует «Древо Жизни 6» при `Global.version = 8`. Для файлов других версий проверяйте схему базы и доступность нужных инструментов.

## Таблицы и коды

У каждой таблицы `id INTEGER PRIMARY KEY`. В столбце «Остальные столбцы» перечислены все колонки после `id`. Код берётся из перечисления `ATTableCode` программы. Код `0` обозначает отсутствие таблицы.

### Объекты и каталоги

Триггеры при вставке и удалении строк этих таблиц добавляют и удаляют соответствующую пару в `Recs`. Для уже заполненных каталогов `EventTypes`, `EventRoles` и `Fields` реестр может покрывать только часть строк.

| Код | Таблица | Назначение | Остальные столбцы |
|---:|---|---|---|
| 3 | `DocumentDetails` | Привязка документа к объекту, основное фото и рамка выделения | `d_id`, `rec_table`, `rec_id`, `d_ord`, `rec_ord`, `ismain`, `x1`, `y1`, `x2`, `y2`, `preview`, `previewdate` |
| 4 | `Documents` | Документы и фотографии | `path`, `preview`, `previewdate`, `previewprop` |
| 5 | `EventDetails` | Участие персоны в событии с указанной ролью | `p_id`, `e_id`, `er_id`, `e_ord`, `p_ord` |
| 6 | `EventRoles` | Каталог ролей участников | `et_id`, `maxcount`, `ord`, `roletype`, `ismain` |
| 7 | `Events` | Экземпляры событий | `et_id` |
| 8 | `EventTypes` | Каталог типов событий | `ord` |
| 9 | `Families` | Роды | `color` |
| 10 | `Fields` | Каталог системных и пользовательских полей | `tablecode`, `datatype`, `area`, `defval`, `noautofill`, `icon`, `et_id`, `et_ord` |
| 13 | `Persons` | Персоны | `sex` |
| 14 | `Places` | Места и их иерархия | `parent_id`, `group_id`, `maskfull`, `maskshort`, `global_id` |
| 15 | `SourceDetails` | Ссылка объекта на источник | `s_id`, `rec_table`, `rec_id`, `s_ord`, `rec_ord` |
| 16 | `Sources` | Источники сведений | `stype` |
| 18 | `Tasks` | Задачи по работе с данными | — |
| 21 | `TaskDetails` | Привязка задачи к объекту | `t_id`, `rec_table`, `rec_id`, `t_ord`, `rec_ord` |

### Реестр, значения и служебные таблицы

Коды этих семи таблиц входят в перечисление программы. Триггеры вставки в `Recs` предусмотрены только для таблиц из предыдущего раздела.

| Код | Таблица | Назначение | Остальные столбцы |
|---:|---|---|---|
| 1 | `ValuesDates` | Дата, вторая граница, календари, тип и ключи сортировки | `f_id`, `rec_table`, `rec_id`, `d`, `m`, `y`, `d2`, `m2`, `y2`, `calendar`, `calendar2`, `type`, `sort`, `sort2`, `sort3`, `sort4`, `lconf`, `ltrust` |
| 2 | `Recs` | Реестр объектов и их общие метаданные | `rec_table`, `rec_id`, `guid`, `di`, `de`, `lconf`, `ltrust`, `fav` |
| 11 | `Global` | Версия формата, идентификаторы, основной язык и параметры файла | `version`, `guid`, `srcguid`, `mainlang`, `params` |
| 12 | `Log` | Журнал операций | `rec_table`, `rec_id`, `action`, `moment`, `name` |
| 17 | `ValuesStr` | Текст с возможным указанием языка | `f_id`, `rec_table`, `rec_id`, `lang`, `vstr`, `lconf`, `ltrust` |
| 19 | `ValuesLinks` | Ссылка между объектами | `f_id`, `rec_table`, `rec_id`, `vlink_table`, `vlink_id`, `lconf`, `ltrust` |
| 20 | `ValuesNum` | Числовые, логические и составные числовые значения | `f_id`, `rec_table`, `rec_id`, `vnum`, `vnum2`, `lconf`, `ltrust` |

## Внешние ключи SQLite

Составной ключ в скобках считается одной связью. В проверенной схеме у всех объявленных внешних ключей установлены `ON UPDATE CASCADE` и `ON DELETE CASCADE`. SQLite применяет каскады при включённом `PRAGMA foreign_keys`.

| Откуда | Куда |
|---|---|
| `Events.et_id`, `EventRoles.et_id`, `Fields.et_id` | `EventTypes.id` |
| `EventDetails.p_id` | `Persons.id` |
| `EventDetails.e_id` | `Events.id` |
| `EventDetails.er_id` | `EventRoles.id` |
| `Places.parent_id` | `Places.id` |
| `DocumentDetails.d_id` | `Documents.id` |
| `SourceDetails.s_id` | `Sources.id` |
| `TaskDetails.t_id` | `Tasks.id` |
| `(rec_table, rec_id)` в `DocumentDetails`, `SourceDetails` и `TaskDetails` | `Recs(rec_table, rec_id)` объекта, к которому относится привязка |
| `(rec_table, rec_id)` во всех четырёх `Values*` | `Recs(rec_table, rec_id)` владельца значения |
| `f_id` во всех четырёх `Values*` | `Fields.id` |
| `ValuesLinks(vlink_table, vlink_id)` | `Recs(rec_table, rec_id)` цели ссылки |

### Уникальные сочетания столбцов

| Таблица | Уникальное сочетание | Что ограничивает |
|---|---|---|
| `Recs` | `(rec_table, rec_id)` | Одну регистрацию объекта |
| `EventDetails` | `(p_id, e_id)` | Одну запись об участии той же персоны в том же событии |
| `DocumentDetails` | `(d_id, rec_table, rec_id)` | Одну привязку документа к тому же объекту |

### Как читать привязки

```mermaid
flowchart LR
    ED["EventDetails"] --> P["Persons"]
    ED --> E["Events"]
    ED --> ER["EventRoles"]
    E --> ET["EventTypes"]
    ER --> ET
    F["Fields"] --> ET
    D["DocumentDetails / SourceDetails / TaskDetails"] --> S["Documents / Sources / Tasks"]
    D --> R["Recs"]
    V["ValuesStr / ValuesNum / ValuesDates / ValuesLinks"] -->|владелец| R
    V --> F
    L["ValuesLinks"] -->|цель| R
    PL["Places"] -->|parent_id| PL
```

Смысл пары `Recs(rec_table, rec_id)` зависит от кода. Например, `(4, Documents.id)` обозначает сам документ, а `(3, DocumentDetails.id)` — его привязку. Цитата и позиция относятся к отдельной ссылке `SourceDetails`. Привязки задач к объектам хранятся в `TaskDetails`. [Документы](https://genery.com/wiki6/ru:data_documents) · [Источники](https://genery.com/wiki6/ru:data_sources) · [Задачи](https://genery.com/wiki6/ru:data_tasks)

### Связи, которые не выражены внешним ключом

- Триггеры обеспечивают регистрацию объектов по паре `(rec_table, rec_id)`. Для перехода к объекту используйте эту пару, а `Recs.id` — для идентификации строки реестра.
- `Fields.tablecode` задаёт область поля по виду объекта. `Fields.et_id` уточняет применимость к типу события.
- Тип роли `EventRoles.et_id` совпадал с типом события `Events.et_id` во всех образцах. Схема проверяет существование роли и события двумя отдельными внешними ключами.
- Для новых и заменяемых периодов именования MCP использует поле 95 в `ValuesDates` с типом 10. Незаданные части даты хранятся как NULL. В ключах сортировки отсутствующие части начала заполняются нулями, конца — девятками, последняя цифра соответственно 2 и 0. Для полной юлианской даты ключ строится по григорианскому эквиваленту. Исходные календарные числа остаются в полях даты. Неизменённые записи других типов не преобразуются.
- `Places.group_id` предположительно группирует исторические названия. Способ выбора идентификатора группы программой не подтверждён. В ATDB версии 8 `preview_place_history` сохраняет доступный номер затронутой группы либо использует свободный ID участника. Для одиночной карточки записывает NULL. В одном образце часть значений не совпадала с существующими `Places.id`. [Справка по местам](https://genery.com/wiki6/ru:data_places)
- Пара `(rec_table, rec_id)` в `Log` может ссылаться на уже удалённый объект. Для импорта из `.at5` зафиксирована служебная пара `(0, 0)`.

## Подтверждённые поля

В таблице приведены коды, полезные для разбора связей и чтения значений. Пользовательские поля проверяйте по каталогу конкретной базы. Назначение поля в формате и возможность записи в GeneoTools описывают разные контракты.

| Владелец | `f_id` | Хранение | Значение |
|---|---:|---|---|
| `Documents` | 8 | `ValuesLinks` → `Places` | Место документа |
| `Events` | 25 | `ValuesLinks` → `Places` | «Откуда» для «Иммиграции» (`et_id = 19`) |
| `Sources` | 110, 115, 142 | `ValuesStr` | Название, описание и ссылка. В ATDB версии 8 редактируются через `preview_source_changes` |
| `Events` | 28 | `ValuesLinks` → `Places` | Место события |
| `Events` | 29 | `ValuesDates` | Дата события |
| `Events` | 120 | `ValuesNum` | Координаты события |
| `Persons` | 63 | `ValuesLinks` → `Places` | Место жительства |
| `Persons` | 64, 65, 66, 67 | `ValuesStr` | Фамилия, фамилия при рождении, имя, отчество соответственно |
| `Persons` | 69, 70 | `ValuesStr` | Префикс и суффикс имени. Соответствуют `NPFX` и `NSFX` при импорте GEDCOM |
| `Persons` | 83 | `ValuesLinks` → `Families` | Род |
| `Persons` | 84 | `ValuesNum` | «Детей нет». При включённом флажке хранится `vnum = 1` |
| `Persons` | 85, 86 | `ValuesStr` | Телефон и email соответственно |
| `Places` | 93, 94 | `ValuesStr` | Название и краткое название места |
| `Places` | 95 | `ValuesDates` | Дата наименования места |
| `SourceDetails` | 105, 108 | `ValuesStr` | Позиция в источнике и цитата соответственно |

## Журнал операций

Ниже приведены подтверждённые операции журнала.

| Значение `action` | Проверенная операция | Признак |
|---|---|---|
| SQL `NULL` | Создание персоны | `rec_table = 13`, `rec_id = Persons.id` новой записи |
| `1` | Правка персоны | Запись о существующей персоне после сохранения правки |
| `2` | Удаление персоны | Сохраняется прежний `rec_id` удалённой персоны |
| `4` | Импорт файла `.at5` | `rec_table = 0` и `rec_id = 0`. `Log.name` содержит путь входного файла |

Остальные коды операций требуют отдельной проверки. [Справка по импорту предыдущих версий](https://genery.com/wiki6/ru:file_import)

## См. также

- [Формат ATDB и правила работы GeneoTools](atdb_format.md)
- [MCP для «Древа Жизни 6»](tools.md)

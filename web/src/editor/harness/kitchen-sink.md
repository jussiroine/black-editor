Short notes and long write-ups share one stream. This one exercises **every block** the editor draws, with _emphasis_, ~~strikethrough~~, `inline code`, a [link to the archive](https://jussiroine.com/archive "Archive") and a bare URL: https://learn.microsoft.com/entra/.

## Lists

- Plain bullets, with a long enough item that it wraps onto a second line, so the hanging indent shows that wrapped lines align with the text and not with the bullet
- Nested lists
  - second level, with **bold**
    - third level
- Back at the top

1. Ordered items keep their numbers
2. Enter continues the list
3. Tab and Shift+Tab indent and outdent

- [ ] A task that is not done yet
- [x] A task that is done
- [ ] Click the box to toggle it

## Quote and rule

> The latest note speaks first. Publishing must cost one commit.
> A long post is a note with more words.

---

### Code

```powershell
# Sign in and list the subscriptions
Connect-AzAccount -Tenant "contoso.onmicrosoft.com"
$subs = Get-AzSubscription | Where-Object { $_.State -eq 'Enabled' }
foreach ($s in $subs) { Write-Host "Subscription: $($s.Name)" }
```

```ts
export function minutes(words: number): number {
  return Math.max(1, Math.round(words / 220)); // the site's 220 wpm
}
```

### A table

| Setting | Value | Notes |
| --- | :---: | --- |
| `PORT` | 8080 | Set by **App Service** |
| `NODE_ENV` | production | See [config](https://example.com/config) |
| `IMAGES_CONTAINER` | img | Public, read-only |

### Images

![Azure CLI creating a resource group](https://jussiroineimg.blob.core.windows.net/img/2023/08/image-517.png)

![A missing image](https://jussiroineimg.blob.core.windows.net/img/1999/01/does-not-exist.png)

#### HTML stays source

<div class="callout">Raw <strong>HTML</strong> is shown as source.</div>

Escaped \*asterisks\* and an autolink <https://jussiroine.com>.

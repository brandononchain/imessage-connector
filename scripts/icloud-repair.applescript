-- Re-enter the saved Apple Account password when iCloud or Messages asks for it.
-- The password is read from the login keychain inside this script and is never printed.
-- argv: keychain service name, keychain account name.

on run argv
	set serviceName to item 1 of argv
	set accountName to item 2 of argv
	try
		set pw to do shell script "/usr/bin/security find-generic-password -s " & quoted form of serviceName & " -a " & quoted form of accountName & " -w"
	on error
		return "vault_empty"
	end try
	if pw is "" then return "vault_empty"

	tell application "System Events"
		-- The alert that says the Mac cannot connect to iCloud or iMessage.
		if exists process "UserNotificationCenter" then
			tell process "UserNotificationCenter"
				if exists window 1 then
					try
						click button "Apple Account Settings…" of window 1
					end try
					try
						click button "Apple Account Settings..." of window 1
					end try
				end if
			end tell
			delay 1
		end if

		set typed to false
		repeat with procName in {"System Settings", "Messages", "FollowUpUI", "CoreServicesUIAgent"}
			if exists process procName then
				tell process procName
					set frontmost to true
					if my hasPasswordField(it) then
						my fillPassword(it, pw)
						set typed to true
					end if
				end tell
			end if
			if typed then exit repeat
		end repeat
	end tell

	set pw to ""
	if not typed then return "no_dialog"

	delay 2
	tell application "System Events"
		if my verificationVisible() then return "needs_verification"
		if my wrongPasswordVisible() then return "wrong_password"
		if my passwordVisible() then return "needs_password"
	end tell
	return "submitted"
end run

on hasPasswordField(proc)
	tell application "System Events"
		try
			if exists (first text field of proc whose subrole is "AXSecureTextField") then return true
		end try
		try
			repeat with w in windows of proc
				if exists (first text field of w whose subrole is "AXSecureTextField") then return true
				try
					if exists sheet 1 of w then
						if exists (first text field of sheet 1 of w whose subrole is "AXSecureTextField") then return true
					end if
				end try
			end repeat
		end try
	end tell
	return false
end hasPasswordField

on fillPassword(proc, pw)
	tell application "System Events"
		set fieldRef to missing value
		try
			set fieldRef to first text field of proc whose subrole is "AXSecureTextField"
		end try
		if fieldRef is missing value then
			repeat with w in windows of proc
				try
					set fieldRef to first text field of w whose subrole is "AXSecureTextField"
				end try
				if fieldRef is missing value then
					try
						set fieldRef to first text field of sheet 1 of w whose subrole is "AXSecureTextField"
					end try
				end if
				if fieldRef is not missing value then exit repeat
			end repeat
		end if
		if fieldRef is missing value then error "password field missing"
		set focused of fieldRef to true
		delay 0.2
		keystroke "a" using command down
		keystroke pw
		delay 0.3
		try
			click button "Next" of window 1 of proc
		end try
		try
			click button "Next" of sheet 1 of window 1 of proc
		end try
		try
			click button "Sign In" of window 1 of proc
		end try
	end tell
end fillPassword

on passwordVisible()
	tell application "System Events"
		repeat with procName in {"System Settings", "Messages", "UserNotificationCenter"}
			if exists process procName then
				if my hasPasswordField(process procName) then return true
			end if
		end repeat
	end tell
	return false
end passwordVisible

on wrongPasswordVisible()
	return my textVisible("incorrect") or my textVisible("try again") or my textVisible("wrong password")
end wrongPasswordVisible

on verificationVisible()
	return my textVisible("verification code") or my textVisible("Enter the code") or my textVisible("two-factor") or my textVisible("Verification Code")
end verificationVisible

on textVisible(snippet)
	tell application "System Events"
		repeat with procName in {"System Settings", "Messages", "UserNotificationCenter", "FollowUpUI", "CoreServicesUIAgent"}
			if exists process procName then
				try
					set blob to ""
					tell process procName
						repeat with w in windows
							try
								set blob to blob & (name of w as string)
							end try
							try
								repeat with t in (static texts of w)
									set blob to blob & (value of t as string)
								end repeat
							end try
						end repeat
					end tell
					if blob contains snippet then return true
				end try
			end if
		end repeat
	end tell
	return false
end textVisible

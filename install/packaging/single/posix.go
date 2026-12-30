//go:build darwin || linux

package main

import (
	"io/fs"
	"os"
	"syscall"
)

const runtimeFile = "runtime/node/bin/node"

func runnable(node entry) bool { return node.Mode == "755" }

func directoryPermissions(_ string, info fs.FileInfo) bool {
	return info.Mode().Perm()&0022 == 0 && info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid())
}

func filePermissions(_ string, info fs.FileInfo, item entry) bool {
	return info.Mode().Perm() == item.permission()
}

func runNode(_ string, node string, args []string) error {
	return syscall.Exec(node, args, os.Environ())
}

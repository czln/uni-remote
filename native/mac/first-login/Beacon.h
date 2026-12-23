#pragma once
#import <Foundation/Foundation.h>
#include "LocalNetwork.hpp"

// Notification only. The caller must own a ready listener on this LAN and
// recheck its explicit enrollment before each announcement.
bool URAnnounce(ur::login::LAN local, NSString *ownerPin);
